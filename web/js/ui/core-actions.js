// Handlers for the core shortcuts: undo/redo, frame and layer navigation, colors, zoom, pixel grid,
// onion skin. Later modules may register handlers for the same ids; the newest runs first.

import * as shortcuts from '../shortcuts.js';
import { guarded } from '../tools/index.js';

export function init(ed) {
  const on = shortcuts.handle;
  on('edit.undo', guarded(() => { if (!ed.history.undo()) ed.status('Nothing to undo'); }));
  on('edit.redo', guarded(() => { if (!ed.history.redo()) ed.status('Nothing to redo'); }));

  const step = (d) => {
    const n = ed.doc.frames.length;
    const f = (ed.frame + d + n) % n;
    ed.setFrame(f);
    ed.setFrameSel(f);
  };
  on('frame.prev', guarded(() => step(-1)));
  on('frame.next', guarded(() => step(1)));
  on('layer.above', guarded(() => ed.setLayer(ed.layer + 1)));
  on('layer.below', guarded(() => ed.setLayer(ed.layer - 1)));

  on('color.swap', () => ed.swapColors());

  on('view.fit', () => ed.view.fit());
  on('view.actual', () => ed.view.setZoom(1));
  on('view.zoom-in', () => ed.view.zoomIn());
  on('view.zoom-out', () => ed.view.zoomOut());
  on('view.grid', () => {
    ed.grid.pixel = !ed.grid.pixel;
    ed.status(`Pixel grid (shown from 8×) ${ed.grid.pixel ? 'on' : 'off'}`);
    ed.emit('view');
    ed.view.requestRender();
  });

  on('view.transparency', () => {
    ed.setTransparency(!ed.transparency);
    ed.status(ed.transparency ? 'Transparency view: red corners on every pixel that is not solid, the stronger the more it lets through' : 'Transparency view off');
  });

  on('onion.toggle', () => {
    ed.setOnion({ on: !ed.onion.on });
    ed.status(`Onion skin ${ed.onion.on ? 'on' : 'off'}`);
  });
}
