// Import image as layer: a PNG/JPG/GIF/WebP from a file picker or dropped on the canvas becomes a
// new layer above the current one, held in every frame. Normal layers snap colors to the palette and
// keep half-transparent pixels unless the user unticks that (an image without any is not asked about); guide layers (reference: true) keep the colors and show at 50%
// opacity, and never go into the game.
// Images larger than the canvas are clipped, or the canvas grows to fit. One undo step.

import { addLayer, createLayer, newDrawing, uniqueLayerName } from '../doc.js';
import { stemOf } from '../docio.js';
import { copyRect, hasHalf } from '../pixels.js';
import { decodeImage, pixelCanvas } from '../canvas.js';
import { ICONS } from '../icons.js';
import { setAlphas } from '../edit-ops.js';
import { clamp } from '../util.js';
import { openDialog, choiceCards } from './dialog-base.js';
import { resizeCanvas, settleSelection } from './dialog-canvas.js';
import { MAX_SIZE } from './dialog-new.js';
import { $, h } from './dom.js';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const isImage = (f) => !!f && (IMAGE_TYPES.includes(f.type) || /\.(png|jpe?g|gif|webp)$/i.test(f.name ?? ''));

// Places an sw x sh image into a W x H buffer: placement 'topleft' | 'center'. Guide layers
// (reference) keep the colors; otherwise they snap to the palette, and without `faint` every pixel
// becomes solid or empty. -> {pixels, clipped}
export function placeImage(src, sw, sh, { W, H, placement = 'topleft', reference = false, faint = true, palette = null }) {
  const dx = placement === 'center' ? Math.trunc((W - sw) / 2) : 0;
  const dy = placement === 'center' ? Math.trunc((H - sh) / 2) : 0;
  const pixels = copyRect(src, sw, sh, { x: -dx, y: -dy, w: W, h: H });
  if (!reference) {
    palette.snapBuffer(pixels);
    if (!faint) setAlphas(pixels, {});
  }
  return { pixels, clipped: dx < 0 || dy < 0 || dx + sw > W || dy + sh > H };
}

// Adds the layer (and grows the canvas first when fit is set). Returns the new layer index.
function importAsLayer(ed, img, { name, reference, placement, faint, fit }) {
  settleSelection(ed);
  const doc = ed.doc;
  const index = Math.min(doc.layers.length, ed.layer + 1);
  const grow = fit && (img.width > doc.width || img.height > doc.height);
  ed.history.change(`Import ${name}`, () => {
    if (grow) resizeCanvas(doc, Math.min(MAX_SIZE, Math.max(doc.width, img.width)), Math.min(MAX_SIZE, Math.max(doc.height, img.height)), 'nw');
    const placed = placeImage(img.pixels, img.width, img.height, { W: doc.width, H: doc.height, placement, reference, faint, palette: ed.palette });
    const layer = createLayer(doc, { name: uniqueLayerName(doc, name), reference, opacity: reference ? 128 : 255 });
    const d = newDrawing(doc, layer, placed.pixels);
    layer.cels = doc.frames.map(() => d);
    addLayer(doc, layer, index);
  }, { pixels: grow ? true : [] });
  ed.setLayer(index);
  return index;
}

export function openImportDialog(ed, file = null) {
  const doc = ed.doc;
  if (!doc) return null;
  let img = null;
  let fileName = '';
  const fileIn = h('input', { type: 'file', accept: IMAGE_TYPES.join(','), class: 'imp-file', hidden: true });
  const chooseBtn = h('button', { type: 'button', class: 'imp-choose', onclick: () => fileIn.click() }, 'Choose image…');
  const dropText = h('div', { class: 'imp-drop-text' }, h('b', {}, 'Drop a PNG, JPG, GIF or WebP here'), h('span', { class: 'muted' }, ' or '), chooseBtn);
  const preview = h('canvas', { class: 'imp-preview', width: 1, height: 1, hidden: true });
  const meta = h('div', { class: 'imp-meta muted' });
  const drop = h('div', { class: 'imp-drop' }, preview, h('div', { class: 'imp-drop-side' }, dropText, meta));
  const nameIn = h('input', { type: 'text', class: 'imp-name', value: 'Image', spellcheck: false, autocomplete: 'off' });
  const fitIn = h('input', { type: 'checkbox', class: 'imp-fit' });
  const fitLabel = h('span', {});
  const warn = h('div', { class: 'imp-warn alert warn', hidden: true },
    h('span', { class: 'imp-warn-icon', html: ICONS.warn }),
    h('div', {}, h('div', { class: 'imp-warn-text' }), h('label', { class: 'check' }, fitIn, fitLabel)));
  const faintIn = h('input', { type: 'checkbox', class: 'imp-faint', checked: true });
  const faint = h('label', { class: 'check', hidden: true }, faintIn, 'Keep half-transparent pixels (else each becomes solid or empty)');
  const opts = { reference: false, placement: 'topleft' };
  const kind = choiceCards('imp-kind', [
    { value: false, title: 'Normal layer', text: 'Colors snap to the nearest palette color.' },
    { value: true, title: 'Guide layer (faded, never in the game)', text: 'Keeps the colors, shown at 50% opacity — for tracing a sketch or photo.' },
  ], false, (v) => { opts.reference = v; update(); }, 'imp-kinds');
  const place = choiceCards('imp-place', [
    { value: 'topleft', title: 'Top-left' },
    { value: 'center', title: 'Centered' },
  ], 'topleft', (v) => { opts.placement = v; update(); }, 'imp-places compact');

  let ctrl = null;
  const update = () => {
    const btn = ctrl?.button('import');
    if (btn) btn.disabled = !img;
    faint.hidden = opts.reference || !img || !hasHalf(img.pixels);
    if (!img) { warn.hidden = true; preview.hidden = true; meta.textContent = ''; return; }
    const big = img.width > doc.width || img.height > doc.height;
    warn.hidden = !big;
    if (big) {
      const fw = Math.min(MAX_SIZE, Math.max(doc.width, img.width));
      const fh = Math.min(MAX_SIZE, Math.max(doc.height, img.height));
      warn.querySelector('.imp-warn-text').textContent = `The image is ${img.width} × ${img.height}, larger than the ${doc.width} × ${doc.height} canvas. ${fitIn.checked ? 'The canvas grows to fit.' : 'Parts outside the canvas are clipped.'}`;
      fitLabel.textContent = `Resize the canvas to fit (${fw} × ${fh})`;
    }
    // Preview: the layer as it will look on the (possibly grown) canvas.
    const W = big && fitIn.checked ? Math.max(doc.width, img.width) : doc.width;
    const H = big && fitIn.checked ? Math.max(doc.height, img.height) : doc.height;
    const placed = placeImage(img.pixels, img.width, img.height, { W, H, placement: opts.placement, reference: opts.reference, faint: faintIn.checked, palette: ed.palette });
    const s = clamp(Math.min(220 / W, 130 / H), 1 / 16, 4);
    preview.width = Math.max(1, Math.round(W * s));
    preview.height = Math.max(1, Math.round(H * s));
    const ctx = preview.getContext('2d');
    ctx.imageSmoothingEnabled = s < 1;
    ctx.globalAlpha = opts.reference ? 0.5 : 1;
    ctx.drawImage(pixelCanvas(placed.pixels, W, H), 0, 0, preview.width, preview.height);
    preview.hidden = false;
    meta.textContent = `${fileName} · ${img.width} × ${img.height}`;
  };
  fitIn.addEventListener('change', update);
  faintIn.addEventListener('change', update);

  const load = async (f) => {
    ctrl?.setError(null);
    if (!isImage(f)) {
      ctrl?.setError(`${f?.name ?? 'That file'} is not a PNG, JPG, GIF or WebP image.`);
      return;
    }
    try {
      img = await decodeImage(f);
    } catch (e) {
      img = null;
      ctrl?.setError(`Could not read ${f.name}: ${e.message}`);
      update();
      return;
    }
    fileName = f.name;
    nameIn.value = stemOf(f.name) || 'Image';
    drop.classList.add('loaded');
    chooseBtn.textContent = 'Choose another…';
    update();
  };
  fileIn.addEventListener('change', () => { if (fileIn.files[0]) load(fileIn.files[0]); });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    const f = e.dataTransfer?.files?.[0];
    if (f) load(f);
  });

  ctrl = openDialog({
    title: 'Import image as layer',
    cls: 'dlg-import',
    width: 600,
    body: [
      drop, fileIn,
      h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Layer'), kind.el),
      h('div', { class: 'row2' },
        h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Placement'), place.el),
        h('label', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Layer name'), nameIn)),
      faint,
      warn,
      h('p', { class: 'fld-hint' }, 'The image becomes one drawing shown in every frame, on a new layer above the current one. Undo removes it.'),
    ],
    focus: file ? nameIn : chooseBtn,
    buttons: [
      { label: 'Cancel', value: null },
      {
        label: 'Import', value: 'import', kind: 'primary', default: true, disabled: true,
        onClick: () => {
          if (!img) return false;
          const name = nameIn.value.trim() || 'Image';
          importAsLayer(ed, img, { name, reference: opts.reference, placement: opts.placement, faint: faintIn.checked, fit: fitIn.checked });
          ed.status(`Imported ${fileName} as ${opts.reference ? 'guide ' : ''}layer “${ed.currentLayer()?.name ?? name}”`);
          return true;
        },
      },
    ],
  });
  if (file) load(file);
  else update();
  return ctrl;
}

// Dropping image files on the canvas opens the import dialog with that file.
export function initDrop(ed) {
  const area = $('#canvas-area');
  if (!area) return;
  const overlay = h('div', { class: 'drop-overlay', hidden: true }, h('div', { class: 'drop-card' }, 'Drop the image to import it as a layer'));
  area.append(overlay);
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  // A file dropped anywhere else must not make the browser navigate away from the editor.
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => { if (hasFiles(e)) e.preventDefault(); });
  let depth = 0;
  area.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || !ed.doc) return;
    e.preventDefault();
    depth++;
    overlay.hidden = false;
  });
  area.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || !ed.doc) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  area.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) overlay.hidden = true;
  });
  area.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    overlay.hidden = true;
    const f = [...e.dataTransfer.files].find(isImage);
    if (f) openImportDialog(ed, f);
    else ed.status('Only PNG, JPG, GIF and WebP images can be imported', 'warn');
  });
}
