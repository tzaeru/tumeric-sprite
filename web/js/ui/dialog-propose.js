// "Propose fill…" (Edit menu, a layer's menu, the proposal row's menu): a fill engine
// (propose/, see engine.js for the contract) proposes pixels for the selection, and the proposal
// the user keeps goes into the proposal of the current layer's drawing (propose-fill.js), never
// into the hand-drawn pixels. Without a selection, or on a guide, locked or hidden layer, the
// status bar says what to do and no dialog opens.
//
// Nothing touches the document until Keep: Propose runs the engine in the background (a progress
// bar; Cancel or Esc stops it and closes), the result shows as a preview of the frame, cropped
// around the fill at a whole zoom (Proposed / Before flips between with and without it), Another
// runs again with a new seed, and Keep writes it as one undo step, shows the proposal if it was
// hidden and goes to the proposal row. Settings, sources and the preview are generic: the engine
// picker shows only with several engines, its params come from engine.params (int, bool, seed
// with a reroll button) and a text field only for engines that take a prompt.
//
// The engine choice, "only where the layer is empty" and each engine's params are remembered
// (localStorage); the sources start from their defaults every time.

import * as shortcuts from '../shortcuts.js';
import * as api from '../api.js';
import { docFromJson } from '../codec.js';
import { drawingLetter } from '../doc.js';
import { maskOutline, clipRect } from '../pixels.js';
import { listEngines, getEngine, resolveParams } from '../propose/engine.js';
import { runEngine } from '../propose/run.js';
import * as PF from '../propose-fill.js';
import { guarded } from '../tools/index.js';
import * as sel from '../selection.js';
import { checkerPattern, pixelCanvas } from '../canvas.js';
import { ICONS } from '../icons.js';
import { loadJSON, saveJSON, plural, clamp } from '../util.js';
import { openDialog, dialogOpen } from './dialog-base.js';
import { h, segmented } from './dom.js';

const STORE_KEY = 'tq-sprite.propose';
const PREVIEW_W = 560; // CSS px the preview may take
const PREVIEW_H = 240;
const MAX_ZOOM = 16;

// What to expect from an engine, beyond its own `about`, where that helps before proposing.
const HINTS = {
  patch: 'Good at texture, dither and colour bands that continue from around the selection. A line crossing it (a horizon) may meet itself with a 1–3 pixel step. It knows nothing of objects and can cut through a tree or a cloud, and a large area with little around it comes out as big copied pieces with seams.',
};

// The layers of the project's other sprites, by path, while their file keeps its mtime.
const others = new Map();

async function otherSprites(doc) {
  const { files } = await api.listFiles();
  const list = files.filter((f) => f.kind === 'tqsprite' && f.path !== doc.path);
  const found = await Promise.all(list.map(async (f) => {
    const hit = others.get(f.path);
    if (hit?.mtime === f.mtime) return hit.entry;
    try {
      const d = await docFromJson((await api.openFile(f.path)).doc);
      const entry = { path: f.path, layers: PF.layerSources(d) };
      others.set(f.path, { mtime: f.mtime, entry });
      return entry;
    } catch {
      return null; // a file that does not open is not offered
    }
  }));
  return found.filter((e) => e?.layers.length);
}

const settings = () => {
  const s = loadJSON(STORE_KEY);
  return s && typeof s === 'object' ? s : {};
};

const randomIn = (p) => {
  const lo = p.min ?? 0;
  const hi = p.max ?? 999999;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
};

// One engine param as a form control -> {el, get(), set(v)}. onChange runs when it changes.
function paramControl(p, value, onChange) {
  const hint = p.tip ? h('span', { class: 'fld-hint' }, p.tip) : null;
  if (p.type === 'bool') {
    const input = h('input', { type: 'checkbox', checked: !!value, dataset: { param: p.id } });
    input.addEventListener('change', onChange);
    return {
      el: h('div', { class: 'pf-param' }, h('label', { class: 'check' }, input, h('span', {}, p.label)), hint),
      get: () => input.checked,
      set: (v) => { input.checked = !!v; },
    };
  }
  const input = h('input', { type: 'number', class: 'pf-num', min: p.min, max: p.max, step: p.step ?? 1, value: String(value), dataset: { param: p.id }, 'aria-label': p.label });
  input.addEventListener('change', onChange);
  const set = (v) => { input.value = String(v); };
  const reroll = p.type === 'seed' ? h('button', {
    type: 'button', class: 'icon-btn pf-reroll', html: ICONS.reset, title: 'Another seed', 'aria-label': 'Another seed',
    onclick: () => { set(randomIn(p)); onChange(); },
  }) : null;
  return {
    el: h('div', { class: 'pf-param' }, h('span', { class: 'fld-label' }, p.label), h('span', { class: 'pf-row' }, input, reroll), hint),
    get: () => input.value,
    set,
  };
}

function openProposeDialog(ed) {
  if (!ed.doc) return null;
  sel.drop(); // floating pixels go into their drawing first; their outline stays selected
  const t = PF.fillTarget(ed);
  if (t.problem) {
    ed.status(t.problem, 'warn');
    return null;
  }
  const engines = listEngines();
  if (!engines.length) {
    ed.status('There is no fill engine to propose with', 'error');
    return null;
  }
  const doc = ed.doc;
  const W = doc.width;
  const H = doc.height;
  const saved = settings();
  let engine = getEngine(saved.engine) ?? engines[0];
  let onlyEmpty = saved.onlyEmpty !== false;
  let fm = PF.fillMask(t.selection, t.drawing, onlyEmpty);
  const context = PF.layerContext(doc, t.layer, t.frame);
  const composite = PF.viewComposite(ed, t.frame);
  let catalog = PF.sourceCatalog({ doc, layerIndex: t.layerIndex, context });
  const checked = new Map(catalog.map((c) => [c.id, c.checked]));
  let loading = true;
  let job = null;
  let result = null; // {rect, pixels (the engine's), mask (it was made for), with (the frame with it)}
  let closed = false;
  let shown = 'with';
  let ctrl = null;

  // ---- what is filled ----
  const summary = h('p', { class: 'pf-summary' });
  const onlyIn = h('input', { type: 'checkbox', checked: onlyEmpty, class: 'pf-only-empty' });
  onlyIn.addEventListener('change', () => {
    onlyEmpty = onlyIn.checked;
    fm = PF.fillMask(t.selection, t.drawing, onlyEmpty);
    changed();
  });
  const letter = t.drawing ? drawingLetter(t.layer, t.drawing) : '';
  const syncSummary = () => {
    summary.textContent = '';
    summary.append(h('b', {}, plural(fm.count, 'pixel')), ` of “${t.layer.name}”${letter ? `, drawing ${letter}` : ''}, frame ${t.frame + 1}`,
      fm.kept ? ` (${plural(fm.kept, 'hand-drawn pixel')} of the selection left as they are)` : '', '. ',
      h('span', { class: 'muted' }, 'The result goes to the layer’s proposal row, apart from your own pixels; proposal pixels already there are replaced.'));
  };

  // ---- the engine ----
  const engineSel = engines.length > 1
    ? h('select', { class: 'pf-engine', 'aria-label': 'Fill engine' }, engines.map((e) => h('option', { value: e.id, selected: e === engine }, e.label)))
    : null;
  const about = h('div', { class: 'pf-about' });
  const paramsEl = h('div', { class: 'pf-params' });
  const prompt = h('textarea', { class: 'pf-prompt', rows: 2, placeholder: 'What should go here?', 'aria-label': 'What to propose' });
  prompt.value = saved.prompt ?? '';
  prompt.addEventListener('input', () => changed());
  const promptFld = h('label', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Guidance'), prompt);
  let controls = new Map(); // param id -> control
  const renderEngine = () => {
    about.textContent = '';
    about.append(h('p', {}, engine.about || engine.label));
    if (HINTS[engine.id]) about.append(h('p', { class: 'fld-hint' }, HINTS[engine.id]));
    const values = resolveParams(engine, saved.params?.[engine.id] ?? {});
    controls = new Map();
    paramsEl.textContent = '';
    for (const p of engine.params) {
      const c = paramControl(p, values[p.id], () => changed());
      controls.set(p.id, c);
      paramsEl.append(c.el);
    }
    promptFld.hidden = !engine.usesPrompt;
  };
  engineSel?.addEventListener('change', () => {
    engine = getEngine(engineSel.value) ?? engine;
    renderEngine();
    changed();
  });
  const readParams = () => resolveParams(engine, Object.fromEntries([...controls].map(([id, c]) => [id, c.get()])));

  // ---- sources ----
  const sourcesEl = h('div', { class: 'pf-sources' });
  const renderSources = () => {
    sourcesEl.textContent = '';
    const groups = new Map();
    for (const c of catalog) {
      if (!groups.has(c.group)) groups.set(c.group, []);
      groups.get(c.group).push(c);
    }
    for (const [g, items] of groups) {
      const box = h('div', { class: 'pf-group' }, h('div', { class: 'pf-group-name' }, g || 'This sprite'));
      for (const c of items) {
        const input = h('input', { type: 'checkbox', checked: !!checked.get(c.id), dataset: { source: c.id } });
        input.addEventListener('change', () => { checked.set(c.id, input.checked); changed(); });
        box.append(h('label', { class: 'check pf-source' }, input, h('span', {}, c.label)));
      }
      sourcesEl.append(box);
    }
    if (loading) sourcesEl.append(h('p', { class: 'fld-hint pf-loading' }, 'Looking for layers in the other sprites…'));
  };
  const chosen = () => catalog.filter((c) => checked.get(c.id)).map((c) => c.source);

  // ---- the preview ----
  const canvas = h('canvas', { class: 'pf-canvas', hidden: true });
  const placeholder = h('p', { class: 'pf-placeholder muted' });
  const progress = h('progress', { class: 'pf-progress', max: 1, value: 0, hidden: true, 'aria-label': 'Proposing' });
  const flip = segmented([
    { value: 'with', label: 'Proposed', title: 'The frame with the proposal' },
    { value: 'without', label: 'Before', title: 'The frame as it is now' },
  ], shown, (v) => { shown = v; flip.sync(v); draw(); }, { cls: 'pf-flip', label: 'Preview' });
  flip.hidden = true;
  const preview = h('div', { class: 'pf-preview' }, h('div', { class: 'pf-stage' }, canvas, placeholder), h('div', { class: 'pf-preview-bar' }, flip, progress));

  // The fill's surroundings at a whole zoom, nearest neighbour, with the mask's outline.
  function draw() {
    if (!result) return;
    const r = result.rect;
    const margin = Math.max(4, Math.round(Math.max(r.w, r.h) * 0.4));
    let crop = clipRect({ x: r.x - margin, y: r.y - margin, w: r.w + 2 * margin, h: r.h + 2 * margin }, W, H);
    const zoom = clamp(Math.floor(Math.min(PREVIEW_W / crop.w, PREVIEW_H / crop.h)), 1, MAX_ZOOM);
    const fit = (pos, size, max, lo, total) => {
      if (size <= max) return [pos, size];
      return [clamp(Math.round(lo - max / 2), 0, total - max), max];
    };
    const [cx, cw] = fit(crop.x, crop.w, Math.floor(PREVIEW_W / zoom), r.x + r.w / 2, W);
    const [cy, ch] = fit(crop.y, crop.h, Math.floor(PREVIEW_H / zoom), r.y + r.h / 2, H);
    crop = { x: cx, y: cy, w: cw, h: ch };
    const src = shown === 'with' ? result.with : composite;
    const px = new Uint32Array(crop.w * crop.h);
    for (let y = 0; y < crop.h; y++) px.set(src.subarray((crop.y + y) * W + crop.x, (crop.y + y) * W + crop.x + crop.w), y * crop.w);
    canvas.width = crop.w * zoom;
    canvas.height = crop.h * zoom;
    canvas.dataset.zoom = String(zoom);
    canvas.dataset.crop = `${crop.x},${crop.y},${crop.w},${crop.h}`;
    const g = canvas.getContext('2d');
    g.fillStyle = checkerPattern(g, Math.max(4, zoom * 2));
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.imageSmoothingEnabled = false;
    g.drawImage(pixelCanvas(px, crop.w, crop.h), 0, 0, canvas.width, canvas.height);
    const m = PF.cropMask(result.mask, W, crop);
    g.beginPath();
    for (const [x0, y0, x1, y1] of maskOutline(m, crop.w, crop.h)) {
      g.moveTo(x0 * zoom + (y0 === y1 ? 0 : 0.5), y0 * zoom + (y0 === y1 ? 0.5 : 0));
      g.lineTo(x1 * zoom + (y0 === y1 ? 0 : 0.5), y1 * zoom + (y0 === y1 ? 0.5 : 0));
    }
    g.lineWidth = 1;
    g.strokeStyle = 'rgba(255, 255, 255, .9)';
    g.setLineDash([4, 4]);
    g.stroke();
    g.strokeStyle = 'rgba(0, 0, 0, .9)';
    g.lineDashOffset = 4;
    g.stroke();
  }

  // ---- state ----
  const blocker = () => {
    if (!fm.count) return fm.kept ? 'Every selected pixel is drawn already — turn off “Only where the layer is empty” to propose over them' : 'The selection is empty';
    if (!chosen().length) return 'Choose at least one source to copy from';
    return '';
  };
  const reason = h('p', { class: 'fld-hint pf-reason', role: 'status' });
  function sync() {
    syncSummary();
    const why = blocker();
    reason.textContent = why;
    reason.hidden = !why;
    const running = !!job;
    settingsEl.disabled = running;
    progress.hidden = !running;
    const has = !!result;
    const b = (v) => ctrl?.button(v);
    if (!ctrl) return;
    b('propose').hidden = has;
    b('propose').disabled = running || loading || !!why; // the other sprites' defaults first
    b('another').hidden = !has || !engine.params.some((p) => p.type === 'seed');
    b('another').disabled = running || !!why;
    b('keep').hidden = !has;
    b('keep').disabled = running;
    ctrl.defaultButton = has ? b('keep') : b('propose');
    flip.hidden = !has || running;
    canvas.hidden = !has;
    placeholder.hidden = has;
    placeholder.textContent = running ? 'Proposing…' : 'Propose to see a result here. Nothing changes until you keep one.';
  }
  // Settings changed: a result made with the old ones is gone.
  function changed() {
    if (result) result = null;
    ctrl?.setError(null);
    sync();
  }

  function remember(params) {
    const s = settings();
    saveJSON(STORE_KEY, {
      ...s, engine: engine.id, onlyEmpty, prompt: engine.usesPrompt ? prompt.value : s.prompt,
      params: { ...(s.params ?? {}), [engine.id]: params },
    });
  }

  async function run(reroll) {
    if (job || blocker()) return;
    if (reroll) {
      for (const p of engine.params) if (p.type === 'seed') controls.get(p.id)?.set(randomIn(p));
    }
    const params = readParams();
    remember(params);
    const mask = fm.mask;
    const request = PF.buildRequest({ doc, mask, context, composite, sources: chosen(), palette: ed.palette.colors, params, prompt: prompt.value });
    ctrl.setError(null);
    result = null;
    progress.value = 0;
    const mine = runEngine(engine.id, request, { onProgress: (f) => { progress.value = clamp(f, 0, 1); } });
    job = mine;
    sync();
    try {
      const r = await mine.promise;
      if (closed || job !== mine) return;
      if (!r?.rect?.w || !r.rect.h) throw new Error('The engine proposed nothing for this selection.');
      result = { ...r, mask, with: PF.compositeWith(ed, t.frame, t.layerIndex, PF.placeResult(doc, t.layer, t.frame, mask, r)) };
      shown = 'with';
      flip.sync(shown);
    } catch (e) {
      if (closed || e?.name === 'AbortError') return;
      ctrl.setError(e?.message ?? String(e));
    } finally {
      if (job === mine) job = null;
      if (!closed) {
        sync();
        draw();
      }
    }
  }

  function keep() {
    if (!result || job) return false;
    const res = PF.keepResult(ed, t, result.mask, result);
    if (res.problem) {
      ctrl.setError(res.problem);
      return false;
    }
    const notes = [];
    if (res.revealed) notes.push(`the proposal of “${t.layer.name}” was hidden and is shown now`);
    if (!ed.showProposals) {
      ed.setShowProposals(true);
      notes.push('proposals were hidden and are shown again');
    }
    ed.setLayer(t.layerIndex, 'proposal');
    ed.status(`Proposed ${plural(fm.count, 'pixel')} for “${t.layer.name}”, frame ${t.frame + 1}, on its proposal row`
      + `${notes.length ? ` — ${notes.join('; ')}` : ''} · Ctrl+Z takes it back; Merge into drawing or In game decide what becomes of it`);
    return true;
  }

  // ---- layout ----
  const settingsEl = h('fieldset', { class: 'pf-settings' },
    h('label', { class: 'check pf-only' }, onlyIn, h('span', {}, h('b', {}, 'Only where the layer is empty'),
      h('span', { class: 'muted' }, ' — your own pixels in the selection are never proposed over'))),
    engineSel ? h('label', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Engine'), engineSel) : null,
    about,
    paramsEl,
    promptFld,
    h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, 'Copy from'), sourcesEl));
  renderEngine();
  renderSources();
  syncSummary();

  ctrl = openDialog({
    title: 'Propose fill',
    cls: 'dlg-propose',
    width: 640,
    focus: 'dialog',
    body: [summary, settingsEl, reason, preview],
    buttons: [
      { label: 'Cancel', value: null, title: 'Close without changing anything (also stops a proposal in progress)' },
      { label: 'Another', value: 'another', title: 'Propose again with a new seed', onClick: () => { run(true); return false; } },
      { label: 'Propose', value: 'propose', kind: 'primary', default: true, title: 'Ask the engine for a proposal (nothing changes yet)', onClick: () => { run(false); return false; } },
      { label: 'Keep', value: 'keep', kind: 'primary', title: 'Put this proposal on the layer’s proposal row (one undo step)', onClick: () => keep() },
    ],
    onClose: () => {
      closed = true;
      job?.cancel();
      job = null;
    },
  });
  sync();

  otherSprites(doc).then((found) => {
    if (closed) return;
    catalog = PF.sourceCatalog({ doc, layerIndex: t.layerIndex, context, others: found });
    for (const c of catalog) if (!checked.has(c.id)) checked.set(c.id, c.checked);
  }).catch(() => { /* the other sprites are not offered */ }).finally(() => {
    if (closed) return;
    loading = false;
    renderSources();
    sync();
  });
  return ctrl;
}

export function init(ed) {
  shortcuts.handle('proposal.fill', guarded(() => { if (!dialogOpen()) openProposeDialog(ed); }));
}
