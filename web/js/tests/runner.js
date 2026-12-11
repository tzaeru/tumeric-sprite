// Tiny test runner: describe/it/assert. run() executes every registered test, renders the
// results into the page and sets window.__testResults = {passed, failed, failures: [{name, message}]}.

const suites = [];
let current = null;

export function describe(name, fn) {
  const suite = { name, tests: [] };
  suites.push(suite);
  const prev = current;
  current = suite;
  fn();
  current = prev;
}

export function it(name, fn) {
  if (!current) throw new Error('it() outside describe()');
  current.tests.push({ name, fn });
}

class AssertionError extends Error {}

function fmt(v) {
  if (ArrayBuffer.isView(v)) return `${v.constructor.name}[${Array.from(v.slice(0, 16)).join(',')}${v.length > 16 ? ',…' : ''}] (${v.length})`;
  try { return JSON.stringify(v); } catch { return String(v); }
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return Number.isNaN(a) && Number.isNaN(b);
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => deepEqual(x, b[i]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

export const assert = {
  ok(v, msg = 'expected truthy') {
    if (!v) throw new AssertionError(`${msg} (got ${fmt(v)})`);
  },
  equal(a, b, msg = '') {
    if (a !== b) throw new AssertionError(`${msg ? msg + ': ' : ''}expected ${fmt(b)}, got ${fmt(a)}`);
  },
  notEqual(a, b, msg = '') {
    if (a === b) throw new AssertionError(`${msg ? msg + ': ' : ''}did not expect ${fmt(b)}`);
  },
  deepEqual(a, b, msg = '') {
    if (!deepEqual(a, b)) throw new AssertionError(`${msg ? msg + ': ' : ''}expected ${fmt(b)}, got ${fmt(a)}`);
  },
  throws(fn, msg = 'expected an exception') {
    try { fn(); } catch { return; }
    throw new AssertionError(msg);
  },
  async rejects(fn, msg = 'expected a rejection') {
    try { await fn(); } catch { return; }
    throw new AssertionError(msg);
  },
};

export async function run(root = document.body) {
  const results = { passed: 0, failed: 0, failures: [] };
  const list = document.createElement('div');
  root.append(list);
  const t0 = performance.now();
  for (const s of suites) {
    const sec = document.createElement('section');
    const h = document.createElement('h2');
    h.textContent = s.name;
    sec.append(h);
    for (const t of s.tests) {
      const row = document.createElement('div');
      const name = `${s.name} › ${t.name}`;
      try {
        await t.fn();
        results.passed++;
        row.className = 'pass';
        row.textContent = `✓ ${t.name}`;
      } catch (e) {
        results.failed++;
        results.failures.push({ name, message: e?.message ?? String(e) });
        row.className = 'fail';
        row.textContent = `✗ ${t.name} — ${e?.message ?? e}`;
        if (!(e instanceof AssertionError)) console.error(name, e);
      }
      sec.append(row);
    }
    list.append(sec);
  }
  const summary = document.createElement('p');
  summary.className = results.failed ? 'summary fail' : 'summary pass';
  summary.textContent = `${results.passed} passed, ${results.failed} failed in ${Math.round(performance.now() - t0)} ms`;
  root.insertBefore(summary, list);
  window.__testResults = results;
  return results;
}
