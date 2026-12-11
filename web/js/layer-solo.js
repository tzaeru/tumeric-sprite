// Solo a layer: Alt+click on a layer's eye in the timeline runs the 'layer.solo' action with
// {layer: index}; it shows only that layer. The same again shows what was visible before. Each
// is one undo step (visibility is part of the document, like the eye itself).
//
// "Again" means: the layer is still the only visible one. If the visibility was changed in
// between (by hand or by undo), Alt+click solos afresh. With nothing remembered (another session)
// Alt+click on the only visible layer shows every layer.

import * as shortcuts from './shortcuts.js';
import { strokeActive } from './tools/index.js';

let ed = null;
let solo = null; // {doc, layer, saved: Map(Layer -> visible)}

const onlyVisible = (doc, layer) => layer.visible && doc.layers.every((l) => l === layer || !l.visible);

export const soloedLayer = () => (solo && ed?.doc === solo.doc && onlyVisible(solo.doc, solo.layer) ? solo.layer : null);

// Toggles solo for the layer at index (default: the current layer). Returns true when anything changed.
export function toggleSolo(index = ed?.layer) {
  const doc = ed?.doc;
  const layer = doc?.layers[index];
  if (!layer || strokeActive()) return false;
  if (doc.layers.length < 2) {
    ed.status(`"${layer.name}" is the only layer`);
    return false;
  }
  if (onlyVisible(doc, layer)) {
    const saved = soloedLayer() === layer ? solo.saved : null;
    ed.history.change('Show the other layers again', () => {
      for (const l of doc.layers) l.visible = saved?.has(l) ? saved.get(l) : true;
    });
    solo = null;
    ed.status(saved ? 'The other layers are shown again' : 'Every layer is shown');
    return true;
  }
  const saved = new Map(doc.layers.map((l) => [l, l.visible]));
  ed.history.change(`Show only "${layer.name}"`, () => {
    for (const l of doc.layers) l.visible = l === layer;
  });
  solo = { doc, layer, saved };
  ed.status(`Showing only "${layer.name}" — Alt+click its eye again to show the other layers`);
  return true;
}

export function init(editor) {
  ed = editor;
  ed.on('doc', () => { solo = null; });
  shortcuts.handle('layer.solo', (info) => {
    toggleSolo(Number.isInteger(info?.layer) ? info.layer : ed.layer);
    return true;
  });
}
