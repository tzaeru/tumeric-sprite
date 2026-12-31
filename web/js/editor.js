// The single app state object and its event bus.
//
// Events (payloads): doc (Doc) · structure () · pixels ({drawing, rect}) · frame (index) ·
// specials ({drawing}: its special values changed; so they may with structure and doc) ·
// layer (index; also when only the side changed) · color () (the colors, the opacity or the palette) ·
// tool () · selection () · view () · transparency () (the transparency view was turned on or off) ·
// history () · saved (result) · status ({text, kind: 'info'|'warn'|'error'}) ·
// cursor ({x, y, inside}) · onion () · proposals () (the "show proposals" toggle) · playing () ·
// ready () (all UI modules initialised and the first doc loaded) · before-save ()
// (the doc is about to be serialized: floating pixels drop into their drawing) ·
// before-change (label) (history.change is about to change the structure: the same) ·
// all-pixels () (every drawing was rewritten: canvas size, whole-sprite flip / rotation).
// Panels re-render on the events they care about; nothing polls.
//
// side: which side of the current layer is worked on, 'drawing' (the hand-drawn pixels) or
// 'proposal' (its proposal layer, see proposal.js). currentDrawing() follows it. Changing layer
// goes back to the drawing side unless asked otherwise (setLayer(i, 'proposal')).

import { History } from './history.js';
import { sideDrawing } from './doc.js';
import { project } from './project.js';
import { clamp } from './util.js';
import { withAlpha } from './pixels.js';

const TOOL_DEFAULTS = {
  size: 1, shape: 'square', pixelPerfect: false, filled: false,
  contiguous: true, sampleMerged: false, mirror: false, dither: false,
};

export function createEditor() {
  const listeners = new Map();
  const ed = {
    get project() { return project; }, // the project's settings (project.js)
    doc: null,
    history: null,
    palette: null,
    frame: 0,
    layer: 0,
    side: 'drawing',
    showProposals: true, // view state: proposals are shown at all (never saved)
    frameSel: { from: 0, to: 0 },
    primary: 0,
    secondary: 0,
    paintAlpha: 255, // how opaque the tools paint, with either color (1..255)
    tool: 'pencil',
    // Every tool has its own options (size, mirror, dither...): switching tools never carries a
    // setting over. toolOpts is the current tool's; tools/index.js adds registered defaults.
    toolDefaults: { ...TOOL_DEFAULTS },
    toolOptions: {}, // tool id -> its options object (made on first use)
    get toolOpts() { return ed.optionsOf(ed.tool); },
    // Set by selection.js. The view reads only these fields (see view.js, "Selection interface").
    selection: null,
    onion: { on: false, before: 1, after: 1 },
    playing: false,
    view: null,
    grid: { pixel: true },
    transparency: false, // the transparency view: red corners on pixels that are not solid (view.js)

    on(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, new Set());
      listeners.get(evt).add(fn);
    },
    emit(evt, data) {
      for (const fn of [...(listeners.get(evt) ?? [])]) {
        try { fn(data); } catch (e) { console.error(`[${evt}] listener failed`, e); }
      }
    },

    // ---------- doc and navigation ----------
    setDoc(doc) {
      const wasPlaying = ed.playing;
      ed.doc = doc;
      ed.history = new History(ed);
      ed.frame = 0;
      ed.frameSel = { from: 0, to: 0 };
      ed.layer = Math.max(0, doc.layers.findLastIndex((l) => !l.glow)); // the top one that is no Glow layer
      ed.side = 'drawing';
      ed.selection = null;
      ed.playing = false;
      ed.emit('doc', doc);
      ed.emit('selection');
      ed.emit('history');
      if (wasPlaying) ed.emit('playing'); // panels drop their "playing" state too
    },
    currentLayer() {
      return ed.doc?.layers[ed.layer] ?? null;
    },
    // What edits on the current side change: the drawing shown in the current cel, or on the
    // proposal side that drawing's proposal; null when there is none yet.
    currentDrawing() {
      return sideDrawing(ed.currentLayer(), ed.frame, ed.side);
    },
    // The drawing shown in the current cel (the hand-drawn one, whatever the side), or null.
    currentCel() {
      return ed.currentLayer()?.cels[ed.frame] ?? null;
    },
    setFrame(i) {
      if (!ed.doc) return;
      i = clamp(i, 0, ed.doc.frames.length - 1);
      if (i === ed.frame) return;
      ed.frame = i;
      ed.emit('frame', i);
    },
    // Frame range selected in the timeline; emits 'frame' too (listeners re-read frame and frameSel).
    setFrameSel(from, to = from) {
      ed.frameSel = { from: Math.min(from, to), to: Math.max(from, to) };
      ed.emit('frame', ed.frame);
    },
    // Goes to layer i, on its drawing side unless side is 'proposal' (which needs a proposal layer).
    setLayer(i, side = 'drawing') {
      if (!ed.doc) return;
      i = clamp(i, 0, ed.doc.layers.length - 1);
      const s = side === 'proposal' && ed.doc.layers[i]?.proposal ? 'proposal' : 'drawing';
      if (i === ed.layer && s === ed.side) return;
      ed.layer = i;
      ed.side = s;
      ed.emit('layer', i);
    },
    // Switches the side of the current layer. False when the layer has no proposal layer.
    setSide(side) {
      if (side === 'proposal' && !ed.currentLayer()?.proposal) return false;
      ed.setLayer(ed.layer, side);
      return true;
    },
    // Keeps frame/layer/side/frameSel valid after structural changes; emits only what changed.
    clampPosition() {
      if (!ed.doc) return;
      const last = ed.doc.frames.length - 1;
      const f = clamp(ed.frame, 0, last);
      const l = clamp(ed.layer, 0, ed.doc.layers.length - 1);
      ed.frameSel = { from: Math.min(ed.frameSel.from, last), to: Math.min(ed.frameSel.to, last) };
      if (f !== ed.frame) { ed.frame = f; ed.emit('frame', f); }
      const s = ed.side === 'proposal' && ed.doc.layers[l]?.proposal ? 'proposal' : 'drawing';
      if (l !== ed.layer || s !== ed.side) { ed.layer = l; ed.side = s; ed.emit('layer', l); }
    },
    // The "show proposals" toggle (view state). Emits 'proposals'.
    setShowProposals(on) {
      if (ed.showProposals === !!on) return;
      ed.showProposals = !!on;
      ed.emit('proposals');
    },

    // ---------- colors and tools ----------
    setColor(which, color) {
      ed[which === 'secondary' ? 'secondary' : 'primary'] = color >>> 0;
      ed.emit('color');
    },
    setPaintAlpha(a) {
      a = clamp(Math.round(a), 1, 255);
      if (a === ed.paintAlpha) return;
      ed.paintAlpha = a;
      ed.emit('color');
    },
    // What a tool paints: the primary or secondary color with the opacity set for painting.
    paintColor(which = 'primary') {
      return withAlpha(ed[which], ed.paintAlpha);
    },
    setTransparency(on) {
      if (ed.transparency === !!on) return;
      ed.transparency = !!on;
      ed.emit('transparency');
    },
    swapColors() {
      [ed.primary, ed.secondary] = [ed.secondary, ed.primary];
      ed.emit('color');
    },
    setTool(id) {
      if (ed.tool === id) return;
      ed.tool = id;
      ed.emit('tool');
    },
    // The options object of a tool (the same object every time, so a stroke sees live changes).
    optionsOf(id) {
      return (ed.toolOptions[id] ??= { ...ed.toolDefaults });
    },
    // Sets an option of the current tool (or of tool `tool`).
    setToolOpt(key, value, tool = ed.tool) {
      ed.optionsOf(tool)[key] = value;
      ed.emit('tool');
    },

    // Onion skin settings: patch = {on, before, after}. Emits 'onion'.
    setOnion(patch) {
      Object.assign(ed.onion, patch);
      ed.emit('onion');
    },
    setPlaying(on) {
      if (ed.playing === !!on) return;
      ed.playing = !!on;
      ed.emit('playing');
    },

    status(text, kind = 'info') {
      ed.emit('status', { text, kind });
    },
  };
  return ed;
}

export const editor = createEditor();
