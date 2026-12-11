// Small pure helpers every layer uses: clamping, plurals, search matching, ranges, preview sizes,
// wheel steps and localStorage access.

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// plural(1, 'frame') -> '1 frame', plural(3, 'frame') -> '3 frames'.
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// A small count in words, as running text has it: numberWord(5) -> 'five', numberWord(12) -> '12'.
export const numberWord = (n) => ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][n] ?? String(n);

// Search boxes: every word of the query occurs in text (case-insensitive); empty matches all.
export const matchesQuery = (text, query) => String(query).toLowerCase().split(/\s+/).filter(Boolean)
  .every((w) => text.toLowerCase().includes(w));

// Why text is not a whole number from min to max ('' when it is), for inline field messages:
// intProblem('0', 1, 60000, 'Duration') -> 'Duration must be from 1 to 60000'. Never clamps.
export function intProblem(text, min, max, what = 'The value') {
  const s = String(text ?? '').trim();
  if (!s) return `${what} is missing`;
  const v = Number(s);
  if (!Number.isFinite(v)) return `${what} must be a number`;
  if (!Number.isInteger(v)) return `${what} must be a whole number`;
  if (v < min || v > max) return `${what} must be from ${min} to ${max}`;
  return '';
}

// "Could not open <path>: <why>", naming the path once: server messages often start with it
// ("<path>: bad JSON", "could not import <path>: …", "<path> not found").
export function openErrorText(path, message) {
  let why = String(message ?? '').trim();
  for (const prefix of [`${path}:`, `could not import ${path}:`, `could not open ${path}:`]) {
    if (why.toLowerCase().startsWith(prefix.toLowerCase())) {
      why = why.slice(prefix.length).trim();
      break;
    }
  }
  if (why === `${path} not found`) why = 'the file is not there any more';
  return `Could not open ${path}: ${why || 'unknown error'}`;
}

// Display size of a w x h preview in a boxW x boxH frame: the largest whole zoom that fits (crisp
// pixels), or scaled down to fit when even 1:1 is too big.
export function thumbFit(w, h, boxW, boxH) {
  if (!(w > 0 && h > 0)) return { width: boxW, height: boxH };
  const s = Math.min(boxW / w, boxH / h);
  const k = s >= 1 ? Math.floor(s) : s;
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

// [a, a+1, ..., b]
export const range = (a, b) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);

// Wheel events -> whole steps, for the canvas and the palette. kind(e) says what an event means:
// 'zoom' (plain wheel, or a touchpad pinch), 'primary' (Ctrl, Cmd on macOS) or 'secondary'
// (with Shift). Browsers send a pinch as Ctrl+wheel too, but with fractional pixel deltas, where a
// mouse notch is a line or page delta or a whole number of pixels; once a pinch is seen, Ctrl+wheel
// pixel deltas zoom for PINCH_MS more, so a whole-number delta inside the gesture does not step
// the color. step(e, kind) -> -1 (up), 1 (down) or 0: a mouse notch is one step, touchpads send
// many small deltas that are summed until they make one, and a new kind starts the sum afresh.
const PINCH_MS = 300;
const WHEEL_STEP = 40; // pixels; a line counts as 40

export class WheelSteps {
  constructor() {
    this.acc = 0;
    this.last = null; // kind of the sum in acc
    this.pinchUntil = -Infinity; // e.timeStamp
  }

  kind(e) {
    if (!(e.ctrlKey || e.metaKey)) return 'zoom';
    if (e.deltaMode === 0 && (!Number.isInteger(e.deltaY) || e.timeStamp < this.pinchUntil)) {
      this.pinchUntil = e.timeStamp + PINCH_MS;
      return 'zoom';
    }
    return e.shiftKey ? 'secondary' : 'primary';
  }

  step(e, kind) {
    if (kind !== this.last) { this.last = kind; this.acc = 0; }
    // deltaMode is read before the deltas: Firefox then reports mouse wheels in lines. Shift+wheel
    // can arrive as a sideways scroll (Chrome, macOS).
    const lines = e.deltaMode !== 0;
    const d = e.deltaY || (kind === 'secondary' && e.deltaX) || 0;
    this.acc += lines ? d * WHEEL_STEP : d;
    if (Math.abs(this.acc) < WHEEL_STEP) return 0;
    const dir = Math.sign(this.acc);
    this.acc = 0;
    return dir;
  }
}

// localStorage holds conveniences only (recent files, panel sizes, the cross-tab clipboard), so
// reading falls back and writing gives up quietly when storage is blocked, full or corrupt.
export function loadJSON(key, fallback = null) {
  try {
    const text = localStorage.getItem(key);
    return text == null ? fallback : JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch { /* storage blocked or full */ }
}
