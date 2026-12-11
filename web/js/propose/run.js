// Runs a fill engine without blocking the editor.
//
//   const job = runEngine('patch', request, { onProgress(fraction) {} });
//   job.promise   // -> result, or rejects with the engine's Error (message fit for the user)
//   job.cancel()  // rejects job.promise with an AbortError at once; no progress comes after it
//
// Engines with worker: true run in a module Web Worker (worker.js), which cancel() terminates.
// The request is copied to the worker, never transferred, so the caller's arrays stay usable.
// Other engines run on the main thread and get an AbortSignal; cancel() aborts it and does not
// wait for the engine to notice.

import { getEngine } from './engine.js';
import './engines.js';

export function runEngine(id, request, { onProgress } = {}) {
  const engine = getEngine(id);
  if (!engine) return { promise: Promise.reject(new Error(`There is no fill engine "${id}".`)), cancel() {} };
  return engine.worker ? inWorker(engine, request, onProgress) : onMainThread(engine, request, onProgress);
}

function inWorker(engine, request, onProgress) {
  let finish;
  const promise = new Promise((resolve, reject) => {
    let worker = null;
    let settled = false;
    finish = (ok, value) => {
      if (settled) return;
      settled = true;
      worker?.terminate();
      (ok ? resolve : reject)(value);
    };
    try {
      worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      finish(false, new Error(`The fill could not start: ${err?.message ?? err}`));
      return;
    }
    worker.onmessage = (e) => {
      const m = e.data ?? {};
      if (m.type === 'progress') {
        if (!settled) onProgress?.(m.fraction);
      } else if (m.type === 'done') {
        finish(true, m.result);
      } else if (m.type === 'error') {
        finish(false, m.name === 'AbortError' ? abortError() : new Error(m.message));
      }
    };
    worker.onerror = (e) => {
      e.preventDefault();
      finish(false, new Error(`The fill stopped: ${e.message || 'its worker could not run'}`));
    };
    worker.onmessageerror = () => finish(false, new Error('The fill result could not be read.'));
    try {
      worker.postMessage({ type: 'run', id: engine.id, request });
    } catch (err) {
      finish(false, new Error(`The fill request could not be sent: ${err?.message ?? err}`));
    }
  });
  return { promise, cancel: () => finish(false, abortError()) };
}

function onMainThread(engine, request, onProgress) {
  const controller = new AbortController();
  let rejectNow;
  const cancelled = new Promise((_, reject) => { rejectNow = reject; });
  const run = Promise.resolve().then(() => engine.run(request, {
    progress: (fraction) => { if (!controller.signal.aborted) onProgress?.(fraction); },
    signal: controller.signal,
  }));
  run.catch(() => {}); // after cancel() nobody waits for it
  return {
    promise: Promise.race([run, cancelled]),
    cancel() {
      if (controller.signal.aborted) return;
      controller.abort();
      rejectNow(abortError());
    },
  };
}

const abortError = () => new DOMException('The fill was cancelled.', 'AbortError');
