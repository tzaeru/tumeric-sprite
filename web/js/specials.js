// Special values: what a project says about single pixels ("sparks fly from here", "door = cellar").
// Pure: no DOM, no editor state. The panel and the tool are ui/specials.js.
//
// A drawing holds them as drawing.specials, a list of [x, y, key, value] in canvas pixels, sorted by
// y, x and key (value null: the key says it all; else a text or a number). One value for a key on a
// pixel, any number of keys, on empty pixels too. Lists are replaced, never changed in place: history,
// linked frames and copies of a drawing share them. A drawing without any has NONE.
//
// They belong to the drawing and never to its proposal; a floating selection carries those of the
// pixels it lifted (Floating.specials, from its own top-left corner). Which keys a project uses is its
// setting `specials` (project.js); spritelib/specials.py is the file's and the game's side of it.

export const NONE = Object.freeze([]);
export const KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/;
export const MAX_TEXT = 1000;

const order = (a, b) => a[1] - b[1] || a[0] - b[0] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0);
const same = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

// Sorted, and of two with one pixel and key the last given.
export function ordered(list) {
  if (!list.length) return NONE;
  const out = list.map((e, i) => [e, i]).sort((a, b) => order(a[0], b[0]) || a[1] - b[1]).map(([e]) => e);
  return out.filter((e, i) => i + 1 === out.length || !same(e, out[i + 1]));
}

export const equal = (a, b) => a === b || (a.length === b.length && a.every((e, i) => same(e, b[i]) && e[3] === b[i][3]));

// The list of a file ([[x, y, key] or [x, y, key, value], ...]); what does not fit a w x h canvas is left out.
export function fromJson(json, w, h) {
  if (!Array.isArray(json)) return NONE;
  return ordered(json.filter((e) => Array.isArray(e) && Number.isInteger(e[0]) && Number.isInteger(e[1])
    && e[0] >= 0 && e[1] >= 0 && e[0] < w && e[1] < h && KEY_RE.test(e[2]))
    .map(([x, y, key, value]) => [x, y, key, typeof value === 'string' || Number.isFinite(value) ? value : null]));
}

export const toJson = (list) => list.map(([x, y, key, value]) => (value == null ? [x, y, key] : [x, y, key, value]));

export const at = (list, x, y) => list.filter((e) => e[0] === x && e[1] === y);

// The list with a value set on a pixel (undefined: taken away; null: the key alone).
export function withValue(list, x, y, key, value) {
  const rest = list.filter((e) => !(e[0] === x && e[1] === y && e[2] === key));
  return value === undefined ? ordered(rest) : ordered([...rest, [x, y, key, value]]);
}

// Those in rect r where mask (r.w * r.h, null: everywhere) is set, from r's corner; and the others.
export function split(list, r, mask = null) {
  const inside = ([x, y]) => x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h && (!mask || !!mask[(y - r.y) * r.w + x - r.x]);
  if (!list.length) return { taken: list, left: list };
  return { taken: list.filter(inside).map(([x, y, k, v]) => [x - r.x, y - r.y, k, v]), left: ordered(list.filter((e) => !inside(e))) };
}

// list with `over` put on it, moved by (dx, dy); what falls off a w x h canvas is gone.
export function pasted(list, over, dx, dy, w, h) {
  const on = (over ?? NONE).map(([x, y, k, v]) => [x + dx, y + dy, k, v]).filter(([x, y]) => x >= 0 && y >= 0 && x < w && y < h);
  return on.length ? ordered([...list, ...on]) : list;
}

// As a w x h picture's flips and turns move them ('flip-h' | 'flip-v' | 'rotate-cw' | 'rotate-ccw' | 'rotate-180').
export function transformed(list, w, h, op) {
  const to = {
    'flip-h': (x, y) => [w - 1 - x, y],
    'flip-v': (x, y) => [x, h - 1 - y],
    'rotate-180': (x, y) => [w - 1 - x, h - 1 - y],
    'rotate-cw': (x, y) => [h - 1 - y, x],
    'rotate-ccw': (x, y) => [y, w - 1 - x],
  }[op];
  return ordered(list.map(([x, y, k, v]) => [...to(x, y), k, v]));
}

// Turned `angle` degrees clockwise around the middle of a w x h picture into the box r that the
// turned picture got (rotate.js: from the old corner). Two that would meet on one pixel with one key
// get a free pixel beside each other.
export function turned(list, w, h, angle, r) {
  const quarter = { 0: null, 90: 'rotate-cw', 180: 'rotate-180', '-180': 'rotate-180', '-90': 'rotate-ccw' }[angle];
  if (quarter === null) return list;
  if (quarter) return transformed(list, w, h, quarter);
  const a = (angle * Math.PI) / 180;
  const taken = new Set();
  const put = (x, y, k) => {
    const id = `${x},${y},${k}`;
    return x >= 0 && y >= 0 && x < r.w && y < r.h && !taken.has(id) && !!taken.add(id);
  };
  return ordered(list.map(([x, y, k, v]) => {
    const px = x + 0.5 - w / 2;
    const py = y + 0.5 - h / 2;
    const nx = Math.min(r.w - 1, Math.max(0, Math.floor(px * Math.cos(a) - py * Math.sin(a) + w / 2 - r.x)));
    const ny = Math.min(r.h - 1, Math.max(0, Math.floor(px * Math.sin(a) + py * Math.cos(a) + h / 2 - r.y)));
    for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
      if (put(nx + dx, ny + dy, k)) return [nx + dx, ny + dy, k, v];
    }
    return [nx, ny, k, v];
  }));
}

// The smallest rect around them, or null.
export function bounds(list) {
  if (!list.length) return null;
  const xs = list.map((e) => e[0]);
  const x = Math.min(...xs);
  return { x, y: list[0][1], w: Math.max(...xs) - x + 1, h: list.at(-1)[1] - list[0][1] + 1 };
}

// ---------- the project's kinds ----------
// Colors for kinds without one of their own, told apart by their key.
const COLORS = ['#ffb347', '#7ad7f0', '#c792ea', '#9ece6a', '#ff7eb6', '#ffd866', '#78a9ff', '#f78c6c'];

export const kindOf = (kinds, key) => kinds.find((k) => k.key === key) ?? null;

export function colorOf(kinds, key) {
  let n = 0;
  for (const c of key) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  return kindOf(kinds, key)?.color ?? COLORS[n % COLORS.length];
}

export const valueText = (value) => (value == null ? '' : String(value));
export const text = (key, value) => (value == null ? key : `${key} = ${value}`);

// What was typed for a key of a kind (null: a kind the project does not name) as its value:
// {value} or {problem}. An unnamed key takes a number when it looks like one, else text.
export function parseValue(kind, typed) {
  const s = String(typed ?? '').trim();
  const number = s !== '' && Number.isFinite(Number(s)) ? Number(s) : null;
  if (kind && kind.value == null) return { value: null };
  if (!s) return kind ? { problem: 'Give it a value' } : { value: null };
  if (s.length > MAX_TEXT) return { problem: `At most ${MAX_TEXT} characters` };
  if (kind?.value === 'number') return number == null ? { problem: 'This one is a number' } : { value: number };
  if (Array.isArray(kind?.value)) return kind.value.includes(s) ? { value: s } : { problem: `One of ${kind.value.join(', ')}` };
  return { value: kind || number == null ? s : number };
}
