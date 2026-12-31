// Every icon in the editor: inline SVG line icons on a 16 px grid, drawn in currentColor.
// Tools get ICONS[tool id] automatically (tools/index.js registerTool).

const ROUND = ' stroke-linecap="round" stroke-linejoin="round"';
const CAP = ' stroke-linecap="round"';
const JOIN = ' stroke-linejoin="round"';
const svg = (body, width = 1.4, ends = ROUND) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${width}"${ends} aria-hidden="true">${body}</svg>`;
const filled = (body) => `<svg viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;
const dot = (x, y) => `<rect x="${x}" y="${y}" width="3" height="3" rx=".5" fill="currentColor" stroke="none"/>`;
const DASHED = 'stroke-dasharray="2.2 1.8" stroke-linecap="butt"';
const THIN_DASHED = 'stroke-dasharray="1.8 1.4" stroke-linecap="butt" stroke-width="1.1"';

export const ICONS = {
  // tools
  pencil: svg('<path d="M2.5 13.5l.8-3.3 7.9-7.9a1.2 1.2 0 0 1 1.7 0l.8.8a1.2 1.2 0 0 1 0 1.7l-7.9 7.9z"/><path d="M9.8 3.7l2.5 2.5M3.3 10.2l2.5 2.5"/>'),
  eraser: svg('<path d="M6 13.5h7.5"/><path d="M2.9 9.6l6.4-6.4a1.2 1.2 0 0 1 1.7 0l2.8 2.8a1.2 1.2 0 0 1 0 1.7l-5.9 5.8H5.6L2.9 10.8a.85.85 0 0 1 0-1.2z"/><path d="M6.2 6.3l4.5 4.5"/>'),
  line: svg(`<path d="M4.5 11.5l7-7"/>${dot(2, 11)}${dot(11, 2)}`),
  rect: svg('<rect x="2.5" y="3.5" width="11" height="9" rx=".8"/>'),
  ellipse: svg('<ellipse cx="8" cy="8" rx="5.8" ry="4.6"/>'),
  fill: svg('<path d="M2.6 8.3l5-5 5.2 5.2-4.4 4.4a1.2 1.2 0 0 1-1.7 0L2.6 9.8a1.1 1.1 0 0 1 0-1.5z"/><path d="M5 1.6l3.2 3.2M3 8.6h9.2"/><path d="M13.9 10.6c.7.9 1.1 1.6 1.1 2.1a1.1 1.1 0 0 1-2.2 0c0-.5.4-1.2 1.1-2.1z" fill="currentColor" stroke-width="1"/>'),
  // dithered from solid to sparse
  gradient: filled('<path d="M2 3h4v10H2zM6 3h2v2H6zM8 5h2v2H8zM6 7h2v2H6zM8 9h2v2H8zM6 11h2v2H6zM10 3h2v2h-2zM12 7h2v2h-2zM10 11h2v2h-2z" fill="currentColor"/>'),
  shade: svg('<circle cx="8" cy="8" r="5.6"/><path d="M8 2.4a5.6 5.6 0 0 1 0 11.2z" fill="currentColor"/>'),
  eyedropper: svg('<path d="M14 2a1.8 1.8 0 0 0-2.6 0L9.8 3.6 9 2.8 7.8 4l4.2 4.2 1.2-1.2-.8-.8L14 4.6A1.8 1.8 0 0 0 14 2z"/><path d="M9.6 5.8l-6.4 6.4-.6 2.2 2.2-.6 6.4-6.4"/>'),
  // a square that fades out into the checkerboard
  opacity: filled('<path d="M2.5 2.5h5.5v11H2.5z" fill="currentColor"/><path d="M8 2.5h2.8v2.7H8zM10.8 5.2h2.7V8h-2.7zM8 8h2.8v2.8H8zM10.8 10.8h2.7v2.7h-2.7z" fill="currentColor" fill-opacity=".6"/>'),
  // a pin: something is at this pixel
  specials: svg('<path d="M8 14.2S3.7 9.9 3.7 6.600a4.3 4.3 0 0 1 8.6 0C12.3 9.9 8 14.2 8 14.200z"/><rect x="6.6" y="5.2" width="2.8" height="2.8" fill="currentColor" stroke="none"/>', 1.3),
  select: svg(`<rect x="2.5" y="3.5" width="11" height="9" ${DASHED}/>`),
  lasso: svg('<path d="M4.6 10.7C2.9 10 2 8.9 2 7.6 2 5 4.7 3 8 3s6 2 6 4.6-2.7 4.6-6 4.6c-.7 0-1.4-.1-2-.2" stroke-dasharray="2.2 1.6" stroke-linecap="butt"/><path d="M5.6 10.5c-.9.5-1.3 1.2-1 1.9.4.9 1.7.9 2.1 1.8"/>'),
  wand: svg('<path d="M2.5 13.5l7.5-7.5"/><path d="M11.5 1.8v2.4M11.5 7.6v1.6M8 5h1.6M13.4 5h1.6M9.2 2.7l.9.9M13.8 7.3l-.9-.9M13.8 2.7l-.9.9"/>'),
  move: svg('<path d="M8 2v12M2 8h12"/><path d="M6.2 3.8L8 2l1.8 1.8M6.2 12.2L8 14l1.8-1.8M3.8 6.2L2 8l1.8 1.8M12.2 6.2L14 8l-1.8 1.8"/>'),

  // brush shapes
  square: filled('<rect x="4" y="4" width="8" height="8" fill="currentColor"/>'),
  round: filled('<circle cx="8" cy="8" r="4.5" fill="currentColor"/>'),

  // selection modes (two overlapping squares) and actions
  modeReplace: svg(`<rect x="3" y="3" width="10" height="10" ${DASHED}/>`),
  modeAdd: svg('<path d="M2.5 2.5h7v4h4v7h-7v-4h-4z" fill="currentColor" fill-opacity=".45"/>'),
  modeSubtract: svg(`<path d="M2.5 2.5h7v4h-3v3h-4z" fill="currentColor" fill-opacity=".45"/><path d="M6.5 6.5h7v7h-7z" ${THIN_DASHED}/>`),
  modeIntersect: svg(`<path d="M2.5 2.5h7v7h-7z" ${THIN_DASHED}/><path d="M6.5 6.5h7v7h-7z" ${THIN_DASHED}/><path d="M6.5 6.5h3v3h-3z" fill="currentColor" stroke="none"/>`),
  flipH: svg('<path d="M8 1.8v12.4" stroke-dasharray="1.6 1.6" stroke-linecap="butt" stroke-width="1.2"/><path d="M5.8 4.2L1.8 11.8h4zM10.2 4.2l4 7.6h-4z"/>'),
  flipV: svg('<path d="M1.8 8h12.4" stroke-dasharray="1.6 1.6" stroke-linecap="butt" stroke-width="1.2"/><path d="M4.2 5.8L11.8 1.8v4zM4.2 10.2l7.6 4v-4z"/>'),
  rotate: svg('<path d="M13 8.5A5 5 0 1 1 11.3 4.3"/><path d="M12.6 1.8v3.2H9.4"/>'),
  // an angle: two arms and the arc between them
  rotateBy: svg('<path d="M13.5 13H2.5l7.3-9.6"/><path d="M7.8 13a5.3 5.3 0 0 0-1.3-3.5"/>'),
  selectAll: svg(`<rect x="2.5" y="2.5" width="11" height="11" ${DASHED}/><rect x="5.5" y="5.5" width="5" height="5" fill="currentColor" stroke="none"/>`),
  deselect: svg(`<rect x="2.5" y="2.5" width="11" height="11" ${DASHED}/><path d="M6 6l4 4M10 6l-4 4"/>`),
  invert: svg(`<rect x="2.5" y="2.5" width="11" height="11" fill="currentColor" fill-opacity=".45" ${DASHED}/><rect x="5.5" y="5.5" width="5" height="5" fill="var(--panel, #242329)" stroke="currentColor" stroke-width="1.2"/>`),
  drop: svg('<path d="M8 2.5v7.5M5 7l3 3 3-3"/><path d="M2.5 13.5h11"/>'),

  // top bar and view
  open: svg('<path d="M1.8 4.2v8.3c0 .5.4.8.8.8h10.2l1.6-5.6H4.2l-1.6 5.6"/><path d="M1.8 4.2c0-.5.4-.9.9-.9h3l1.3 1.4h5.2c.5 0 .9.4.9.9v1.7"/>', 1.3, JOIN),
  new: svg('<path d="M9.5 1.8H4a1 1 0 0 0-1 1v10.4a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.3z"/><path d="M9.5 1.8v3.5H13M8 7.5v4.5M5.8 9.8h4.4"/>', 1.3, JOIN),
  save: svg('<path d="M2.5 3a.8.8 0 0 1 .8-.8h7.9l2.3 2.3v8.2a.8.8 0 0 1-.8.8H3.3a.8.8 0 0 1-.8-.8z"/><path d="M5 2.2v3.3h5.3V2.2M4.8 13.5V9.3h6.4v4.2"/>', 1.3, JOIN),
  undo: svg('<path d="M5.5 3.5L2.5 6.5l3 3"/><path d="M2.8 6.5h6.7a3.8 3.8 0 0 1 0 7.5H7"/>'),
  redo: svg('<path d="M10.5 3.5l3 3-3 3"/><path d="M13.2 6.5H6.5a3.8 3.8 0 0 0 0 7.5H9"/>'),
  export: svg('<path d="M8 10V2.2M5 5l3-3 3 3"/><path d="M3 8.5v4.7c0 .4.3.8.8.8h8.4c.5 0 .8-.4.8-.8V8.5"/>', 1.3),
  help: svg('<rect x="1.5" y="4" width="13" height="8.5" rx="1.2"/><path d="M4 6.6h.01M6.3 6.6h.01M8.6 6.6h.01M10.9 6.6h.01M4.8 9.9h6.4"/>', 1.3, CAP),
  chevron: svg('<path d="M4.5 6.2L8 9.8l3.5-3.6"/>', 1.5),
  zoomIn: svg('<circle cx="7" cy="7" r="4.5"/><path d="M10.4 10.4L14 14M5 7h4M7 5v4"/>', 1.4, CAP),
  zoomOut: svg('<circle cx="7" cy="7" r="4.5"/><path d="M10.4 10.4L14 14M5 7h4"/>', 1.4, CAP),
  fit: svg('<path d="M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5"/><rect x="5" y="5" width="6" height="6" rx=".6"/>'),
  // the room overlay: a doorway on the floor line (exits, the walkable area)
  room: svg('<path d="M1.8 13.5h12.4"/><path d="M4.5 13.5V3.3c0-.5.4-.8.8-.8h5.4c.4 0 .8.3.8.8v10.2"/><path d="M9.2 8.4h.01" stroke-width="1.8"/>'),
  grid: svg('<rect x="2" y="2" width="12" height="12" rx=".5"/><path d="M6 2v12M10 2v12M2 6h12M2 10h12"/>', 1.2, ''),

  // the transparency view: a pixel with red corners
  transparency: svg('<path d="M2 5V2h3M11 2h3v3M14 11v3h-3M5 14H2v-3" stroke="#ff4a55" stroke-width="1.7" stroke-linejoin="miter" stroke-linecap="butt"/><rect x="5.2" y="5.2" width="5.6" height="5.6" fill="currentColor" fill-opacity=".35" stroke-width="1"/>'),

  // timeline
  eye: svg('<path d="M1.6 8S4 3.8 8 3.8 14.4 8 14.4 8 12 12.2 8 12.2 1.6 8 1.6 8z"/><circle cx="8" cy="8" r="1.9"/>', 1.3),
  eyeOff: svg('<path d="M2.2 6.6C3.8 8.7 5.7 9.8 8 9.8s4.2-1.1 5.8-3.2M4.3 8.9l-1.1 1.6M8 9.9v2M11.7 8.9l1.1 1.6"/>', 1.3),
  lock: svg('<rect x="3.6" y="7.2" width="8.8" height="6.3" rx="1.2"/><path d="M5.6 7.2V5.4a2.4 2.4 0 0 1 4.8 0v1.8"/>', 1.3),
  unlock: svg('<rect x="3.6" y="7.2" width="8.8" height="6.3" rx="1.2"/><path d="M5.6 7.2V5.4a2.4 2.4 0 0 1 4.6-.9"/>', 1.3),
  ref: svg('<rect x="2.5" y="2.5" width="8" height="8" rx="1" stroke-dasharray="1.6 1.4"/><rect x="5.5" y="5.5" width="8" height="8" rx="1"/>', 1.2),
  // scale reference: another sprite (a little figure) shown in the frame (ui/reference.js)
  refSprite: svg('<rect x="1.8" y="2.3" width="12.4" height="11.4" rx="1.2"/><circle cx="8" cy="6.1" r="1.6"/><path d="M5.3 13.7v-2.5a2.7 2.7 0 0 1 5.4 0v2.5"/>', 1.3),
  plus: svg('<path d="M8 3v10M3 8h10"/>', 1.5),
  // color variants: two swatches, the second in front and filled
  moon: svg('<path d="M13 9.7A5.6 5.6 0 0 1 6.3 3a5.6 5.6 0 1 0 6.7 6.7z"/>', 1.3),
  variants: svg('<rect x="2" y="2" width="7.5" height="7.5" rx="1.3"/><rect x="6.5" y="6.5" width="7.5" height="7.5" rx="1.3" fill="currentColor" fill-opacity=".45"/>', 1.3),
  dup: svg('<rect x="5.2" y="5.2" width="8.3" height="8.3" rx="1.3"/><path d="M10.8 5.2V3.8c0-.7-.6-1.3-1.3-1.3H3.8c-.7 0-1.3.6-1.3 1.3v5.7c0 .7.6 1.3 1.3 1.3h1.4"/>', 1.3),
  trash: svg('<path d="M2.8 4.3h10.4M6.3 4.3V2.8h3.4v1.5M4.2 4.3l.6 8.8c0 .4.4.7.8.7h4.8c.4 0 .8-.3.8-.7l.6-8.8M6.7 6.7v4.6M9.3 6.7v4.6"/>', 1.2),
  right: svg('<path d="M6.2 3.8 10.4 8l-4.2 4.2"/>', 1.6),
  play: filled('<path d="M4.6 2.9v10.2c0 .5.5.8.9.5l7.8-5.1c.4-.2.4-.8 0-1L5.5 2.4c-.4-.3-.9 0-.9.5z" fill="currentColor"/>'),
  stop: filled('<rect x="3.8" y="3.8" width="8.4" height="8.4" rx="1.3" fill="currentColor"/>'),
  tag: svg('<path d="M2.6 3.6c0-.6.4-1 1-1h4.3l5.5 5.4-5.4 5.4-5.4-5.5z"/><circle cx="5.5" cy="5.5" r=".9"/>', 1.3),
  onion: svg('<circle cx="6" cy="8" r="3.9"/><circle cx="10" cy="8" r="3.9" stroke-dasharray="1.5 1.4"/>', 1.3),
  // proposal layers: machine-made pixels (a sparkle beside a dashed pixel block)
  proposal: svg('<rect x="2.5" y="6.5" width="7" height="7" rx="1" stroke-dasharray="1.6 1.4" stroke-linecap="butt"/><path d="M11.5 1.8v2.6M11.5 6.6v2.6M8.2 5.5h2.6M12.2 5.5h2.6" stroke-width="1.3"/>', 1.2),
  cel: svg('<rect x="2.5" y="3.5" width="11" height="9" rx="1.6"/><path d="M8 3.5v9"/><path d="M2.5 5.1c0-.9.7-1.6 1.6-1.6H8v9H4.1c-.9 0-1.6-.7-1.6-1.6z" fill="currentColor" stroke="none"/>', 1.3),
  link: svg('<path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2a2.6 2.6 0 0 0-3.7-3.7l-.8.8"/><path d="M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.8-.8"/>', 1.3),
  unlink: svg('<path d="M9.6 3.9l.6-.6a2.6 2.6 0 0 1 3.7 3.7l-1.7 1.7"/><path d="M6.4 12.1l-.6.6a2.6 2.6 0 0 1-3.7-3.7l1.7-1.7"/><path d="M2.4 3.4l1.5 1M5.6 1.8l.4 1.7M13.6 12.6l-1.5-1M10.4 14.2l-.4-1.7"/>', 1.3),
  // focus mode: the panels step aside
  focus: svg('<path d="M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5"/>', 1.4),

  // palette
  swap: svg('<path d="M3 5.5h9.5M10 3l2.5 2.5L10 8M13 10.5H3.5M6 8l-2.5 2.5L6 13"/>'),
  reset: svg('<path d="M3.2 7.8a4.9 4.9 0 1 0 1.5-3.5"/><path d="M4.3 1.8v2.8h2.8"/>'),

  // messages, dialogs, files
  close: svg('<path d="M4 4l8 8M12 4l-8 8"/>', 1.5, CAP),
  warn: svg('<path d="M8 2.2l6.2 11H1.8z"/><path d="M8 6.6v3M8 11.6h.01"/>'),
  error: svg('<circle cx="8" cy="8" r="6"/><path d="M8 4.8v3.8M8 11.2h.01"/>', 1.5, CAP),
  info: svg('<circle cx="8" cy="8" r="6"/><path d="M8 7.3v4M8 4.9h.01"/>', 1.4, CAP),
  check: svg('<path d="M3.2 8.4l3 3 6.6-6.8"/>', 1.6),
  file: svg('<path d="M9.5 1.8H4a1 1 0 0 0-1 1v10.4a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.3z"/><path d="M9.5 1.8v3.5H13"/>', 1.3, JOIN),
  fileAse: svg('<path d="M9.5 1.8H4a1 1 0 0 0-1 1v10.4a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.3z"/><path d="M9.5 1.8v3.5H13M5.6 11.6l2.4-5 2.4 5M6.5 9.8h3"/>', 1.3, JOIN),
  image: svg('<rect x="2" y="2.5" width="12" height="11" rx="1"/><path d="M2.4 11.6l3.6-3.8 2.6 2.7 1.8-1.8 3.2 3.2"/><circle cx="10.6" cy="5.8" r="1.2"/>', 1.3),
};

// Arrow from the centre towards one of 8 directions ('n', 'ne', ... 'nw'), for the canvas anchor grid.
const ARROWS = {
  nw: 'M11 11L5 5M5 9V5h4', n: 'M8 12V4M5 7l3-3 3 3', ne: 'M5 11l6-6M7 5h4v4',
  w: 'M12 8H4M7 5L4 8l3 3', e: 'M4 8h8M9 5l3 3-3 3',
  sw: 'M11 5l-6 6M5 7v4h4', s: 'M8 4v8M5 9l3 3 3-3', se: 'M5 5l6 6M11 7v4H7',
};
export const arrowIcon = (dir) => svg(`<path d="${ARROWS[dir]}"/>`);
