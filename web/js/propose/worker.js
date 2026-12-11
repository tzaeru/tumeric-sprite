// Module Web Worker that runs one fill engine for run.js. No DOM.
//   in:  { type: 'run', id, request }
//   out: { type: 'progress', fraction }, then { type: 'done', result } or { type: 'error', name, message }
// run.js cancels by terminating the worker.

import { getEngine } from './engine.js';
import './engines.js';

self.onmessage = async (e) => {
  const { type, id, request } = e.data ?? {};
  if (type !== 'run') return;
  try {
    const engine = getEngine(id);
    if (!engine) throw new Error(`There is no fill engine "${id}".`);
    const progress = (fraction) => self.postMessage({ type: 'progress', fraction });
    const result = await engine.run(request, { progress, signal: { aborted: false } });
    const transfer = result?.pixels?.buffer ? [result.pixels.buffer] : [];
    self.postMessage({ type: 'done', result }, transfer);
  } catch (err) {
    self.postMessage({ type: 'error', name: err?.name ?? 'Error', message: err?.message ?? String(err) });
  }
};
