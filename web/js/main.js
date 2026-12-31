// Bootstrap: load the project's settings (project.js), build the view, initialise every UI module,
// load the project palette, then open ?file=<path> or start an untitled sprite, and say what the
// server ignored in the settings file.
//
// Plugging in a module: export init(editor) from it, import it below and add it to MODULES.
// Tool modules register their tools on import (registerTool) and need no init.

import { editor } from './editor.js';
import { View } from './view.js';
import { Palette } from './palette.js';
import { setProject } from './project.js';
import * as api from './api.js';
import * as shortcuts from './shortcuts.js';
import * as tools from './tools/index.js';
import { ensurePalette, untitledDoc } from './docio.js';
import { openFile } from './ui/file-flow.js';
import { ask } from './ui/dialog-base.js';
import { h } from './ui/dom.js';

// ---- tools (each module registers itself) ----
import './tools/brush.js';
import './tools/shapes.js'; // line, rect, ellipse
import './tools/fill.js';
import './tools/gradient.js';
import './tools/eyedropper.js';
import './tools/shade.js';
import './tools/opacity.js';
import './tools/specials.js';
import './tools/select.js'; // select (rectangle or freehand), magic wand
import './tools/move.js';

// ---- UI modules ----
import * as coreActions from './ui/core-actions.js';
import * as topbar from './ui/topbar.js';
import * as toolbar from './ui/toolbar.js';
import * as statusbar from './ui/statusbar.js';
import * as selection from './selection.js';
import * as clipboard from './clipboard.js';
import * as timeline from './ui/timeline.js';
import * as preview from './ui/preview.js';
import * as palettePanel from './ui/palette-panel.js';
import * as dialogs from './ui/dialogs.js';
import * as spriteOps from './sprite-ops.js';
import * as reference from './ui/reference.js';
import * as roomOverlay from './ui/room-overlay.js';
import * as variants from './ui/variants.js';
import * as moods from './ui/moods.js';
import * as replaceDialog from './ui/dialog-replace.js';
import * as outlineDialog from './ui/dialog-outline.js';
import * as opacityDialog from './ui/dialog-opacity.js';
import * as specialsUi from './ui/specials.js';
import * as rotateDialog from './ui/dialog-rotate.js';
import * as proposeDialog from './ui/dialog-propose.js';
import * as toast from './ui/toast.js';
import * as layerSolo from './layer-solo.js';
import * as start from './ui/start.js';

// Initialised in this order. Order matters for shared shortcut ids: the handler registered last
// runs first (the timeline's Delete empties a cel only when the clipboard's has nothing to clear).
const MODULES = [shortcuts, tools, coreActions, topbar, toolbar, statusbar, selection, clipboard, timeline, preview, palettePanel, dialogs, spriteOps, reference, roomOverlay, variants, moods, replaceDialog, outlineDialog, opacityDialog, specialsUi, rotateDialog, proposeDialog, toast, layerSolo, start];

// Used only when the palette API is unreachable, so the editor still starts.
const FALLBACK_PALETTE = {
  path: '', name: 'fallback',
  colors: [{ r: 8, g: 6, b: 14, name: 'Black' }, { r: 255, g: 255, b: 255, name: 'White' }],
};

// A mouse click never leaves focus on a button outside dialogs and popups, so Enter, Space and
// the arrow keys keep reaching the editor's shortcuts. (Capture phase: the focus is gone before
// the button's action runs, so a dialog it opens has nothing to hand the focus back to.)
document.addEventListener('click', (e) => {
  const button = e.detail > 0 && e.target.closest?.('button');
  if (button && !button.closest('#dialog-root, #popup-root')) button.blur();
}, true);

// Without the project's settings the editor does not start: it would offer no presets, hide the
// project's rooms and moods, and save a new sprite with no palette named. (A server started before
// an update of the editor answers like this until it is started again; one whose settings file
// cannot be read answers 503 with what is wrong, until the file is fixed.)
function refuseToStart(error) {
  const root = document.getElementById('dialog-root');
  root.innerHTML = '<div class="dlg-backdrop"><div class="dlg boot-error" role="alertdialog">'
    + '<div class="dlg-head"><h2>The editor could not start</h2></div>'
    + '<div class="dlg-body"><p></p><p class="dlg-lead"></p></div></div></div>';
  root.querySelector('p').textContent = `The server did not give the project’s settings: ${error.message}.`;
  root.querySelector('.dlg-lead').textContent = error.status === 503 ? 'Fix the file and reload this page.'
    : 'Stop the server, start it again and reload this page.';
}

// What the server ignored in the project's settings file (a mistyped key, a value that does not
// fit) would otherwise only be in its terminal.
function showSettingsWarnings(warnings) {
  if (!warnings.length) return;
  ask({
    title: 'Check the project’s settings',
    icon: 'warn',
    cls: 'settings-warnings',
    width: 560,
    message: 'The editor ignored parts of the project’s settings file:',
    detail: h('ul', {}, warnings.map((w) => h('li', {}, w))),
    buttons: [{ label: 'OK', value: 'ok', kind: 'primary', default: true }],
  });
}

async function boot() {
  // First of all: the modules build what the project has (its presets, rooms, moods) as they start.
  let project;
  try {
    project = setProject(await api.project());
  } catch (e) {
    refuseToStart(e);
    return;
  }
  editor.view = new View(editor, document.getElementById('canvas-area'));
  for (const m of MODULES) {
    try {
      m.init(editor);
    } catch (e) {
      console.error('module init failed', e);
      editor.status(`A panel failed to start: ${e.message}`, 'error');
    }
  }

  const file = new URLSearchParams(location.search).get('file');
  try {
    await ensurePalette(editor);
  } catch (e) {
    editor.palette = new Palette(FALLBACK_PALETTE);
    editor.status(`Could not load the palette: ${e.message}`, 'error');
  }
  editor.setColor('primary', editor.palette.defaultPrimary());
  editor.setColor('secondary', 0);

  if (file) await openFile(file, { guard: false, link: true }).catch(() => { /* reported in the status bar */ });
  if (!editor.doc) editor.setDoc(untitledDoc());
  editor.emit('ready');
  showSettingsWarnings(project.warnings);
}

window.__editor = editor; // handy in the devtools console and for browser tests
boot();
