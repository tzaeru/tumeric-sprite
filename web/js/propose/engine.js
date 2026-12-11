// Registry of fill engines for "Propose fill…". No DOM: workers import it too.
//
// An engine proposes pixels for a masked area of a layer. It knows nothing about documents,
// layers or history; the caller builds a request and turns the result into a proposal.
//
//   registerEngine({
//     id, label,            // 'patch', 'Patch synthesis'
//     about,                // one or two sentences for the dialog
//     usesPrompt,           // true: takes free-text guidance (request.prompt)
//     worker,               // true: pure computation, runEngine() runs it in a Web Worker;
//                           // false: runs on the main thread (an engine that calls the server)
//     params: [{ id, label, type: 'int' | 'bool' | 'seed', min, max, step, default, tip }],
//     async run(request, hooks) { return result; },
//   });
//
//   request = { width, height,
//               mask,       // Uint8Array(width*height), 1 = pixel to propose
//               context,    // Uint32Array: the target layer now; values under the mask are ignored
//               composite,  // Uint32Array: everything visible
//               sources,    // [{ label, width, height, pixels: Uint32Array }]; 0 = not usable
//               palette,    // Uint32Array of the project palette's colours
//               prompt,     // string, for engines with usesPrompt
//               params };   // { [param id]: value }
//   hooks = { progress(fraction0to1), signal /* { aborted } or an AbortSignal */ };
//   result = { rect: { x, y, w, h }, pixels /* Uint32Array(rect.w*rect.h), 0 outside the mask */ };
//
// Pixels use the editor's encoding (pixels.js): alpha in the top byte, 0 = empty. A failed run
// rejects with an Error whose message can be shown to the user as is; a cancelled one with an
// AbortError. An empty mask gives an empty rect (w = h = 0).
//
// Built-in engines register themselves when engines.js is imported (run.js and worker.js do).
// A worker engine must be listed there, or the worker will not know it.

const engines = new Map();
const PARAM_TYPES = ['int', 'bool', 'seed'];

export function registerEngine(engine) {
  const { id, label, run, params = [] } = engine ?? {};
  if (typeof id !== 'string' || !id) throw new Error('A fill engine needs an id');
  if (engines.has(id)) throw new Error(`Fill engine "${id}" is already registered`);
  if (typeof run !== 'function') throw new Error(`Fill engine "${id}" has no run()`);
  for (const p of params) {
    if (!p?.id || !PARAM_TYPES.includes(p.type)) throw new Error(`Fill engine "${id}": bad param ${JSON.stringify(p)}`);
  }
  const entry = Object.freeze({
    ...engine,
    label: label ?? id,
    about: engine.about ?? '',
    usesPrompt: !!engine.usesPrompt,
    worker: !!engine.worker,
    params: Object.freeze(params.map((p) => Object.freeze({ ...p }))),
  });
  engines.set(id, entry);
  return entry;
}

// Tests register throwaway engines; this takes one out again.
export function unregisterEngine(id) {
  return engines.delete(id);
}

export const listEngines = () => [...engines.values()];

export const getEngine = (id) => engines.get(id) ?? null;

// { [param id]: default } for an engine (or its params array).
export function defaultParams(engineOrParams) {
  const params = Array.isArray(engineOrParams) ? engineOrParams : engineOrParams?.params ?? [];
  return Object.fromEntries(params.map((p) => [p.id, p.default ?? (p.type === 'bool' ? false : p.min ?? 0)]));
}

// Every param of the engine with a valid value: missing or unusable values take the default,
// numbers are rounded onto the step grid and clamped to min..max, bools are coerced.
export function resolveParams(engineOrParams, values = {}) {
  const params = Array.isArray(engineOrParams) ? engineOrParams : engineOrParams?.params ?? [];
  const out = defaultParams(params);
  for (const p of params) {
    const v = values?.[p.id];
    if (v === undefined || v === null || v === '') continue;
    if (p.type === 'bool') {
      out[p.id] = v === true || v === 1 || v === 'true';
      continue;
    }
    let n = Number(v);
    if (!Number.isFinite(n)) continue;
    const min = p.min ?? -Infinity;
    const max = p.max ?? Infinity;
    const step = p.step ?? 1;
    const base = Number.isFinite(min) ? min : 0;
    n = base + Math.round((n - base) / step) * step;
    if (n > max) n -= Math.ceil((n - max) / step) * step;
    out[p.id] = Math.max(min, Math.min(max, n));
  }
  return out;
}
