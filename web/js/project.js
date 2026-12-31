// The project's settings: what GET /api/project answers, from the project's tumeric-sprite.json
// or, without one, the server's defaults. main.js loads them before any module starts
// (setProject) and they stay the same for the page; editor.project is this object too.
//
//   name, root, godot      the project folder; whether it has a project.godot
//   palette, ramps         the palette new sprites record, and its ramp layout {size, count} (null: none)
//   sprites_dir            where new sprites go
//   export_dir             the export folder of new sprites
//   skip_dirs              the folders the server never walks or writes: lower-case names in the
//                          project's root, or paths ('tools/sprite') for one deeper down
//   untitled {w, h}        the size of the sprite the editor starts with
//   presets, default_preset   the sizes New sprite… offers: {id, title, w, h, text, export: {mode,
//                          scene?}, layer?, hint?}; one with a hint is on the start panel too
//   rooms                  null, or how the project's room scenes are made: {base_scene, player_node,
//                          before_node, light_property, storyboard, new_room_hint, overlay}
//   moods                  null, or {dir, fade_ms, hint}: palette moods kept as files of the project
//   strips                 null, or {fps, speeds: {name: fps}}: the game reads PNG strips
//                          (name@4.png, name@4.glow.png), which open as sprites and are what new
//                          sprites export; and how fast it plays them
//   specials               the special values its pixels can have, as the editor offers them: [{key, name,
//                          value (null, 'text', 'number' or a list of texts), color, note}]
//                          (specials.js); setSpecials() after the page changed the settings file
//   godot_files            false: the game is not made with Godot, and the editor does not speak of it
//   warnings               what the server ignored in the settings file, and why; main.js shows
//                          them when the editor starts
//
// Features: the parts of the editor only some projects have are on while their key here is set:
// 'rooms' (the room overlay, Add to room scene, the storyboard room picker), 'moods' (Moods…, the
// Light layer), 'ramps' (Shade) and 'strips' (links to strips, the Glow layer, the preview as the
// game shows it). shortcuts.js tags its entries with them.

// Until the server has answered: nothing optional, and no palette named. (Without an answer the
// editor does not start, see main.js: a new sprite must record the project's palette.)
const FALLBACK = {
  name: '', root: '', godot: true, config: null,
  palette: '', ramps: null,
  sprites_dir: 'sprites', export_dir: 'sprites/export', skip_dirs: [],
  untitled: { w: 32, h: 32 }, default_preset: '', presets: [],
  rooms: null, moods: null, strips: null, specials: [], godot_files: true, warnings: [],
};

const side = (v) => Number.isInteger(v) && v >= 1;
const record = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

// How the project's new sprites are exported, unless a preset says otherwise.
export const newMode = (p = project) => (p.strips ? 'strip' : 'sprite');

// A preset as the dialogs use it, or null when it has no id or size.
function preset(p, mode) {
  if (!record(p) || typeof p.id !== 'string' || !p.id || p.id === 'custom' || !side(p.w) || !side(p.h)) return null;
  return { ...p, title: p.title || p.id, text: p.text ?? '', export: { mode, ...record(p.export) } };
}

export let project = FALLBACK;

// Takes the server's answer (missing parts keep their fallback) and returns the settings.
export function setProject(json) {
  const p = { ...FALLBACK, ...record(json) };
  for (const key of ['palette', 'sprites_dir', 'export_dir']) if (typeof p[key] !== 'string' || !p[key]) p[key] = FALLBACK[key];
  p.skip_dirs = (Array.isArray(p.skip_dirs) ? p.skip_dirs : []).map((d) => String(d).toLowerCase());
  p.untitled = side(p.untitled?.w) && side(p.untitled?.h) ? p.untitled : FALLBACK.untitled;
  p.ramps = record(p.ramps);
  p.rooms = record(p.rooms);
  p.moods = record(p.moods);
  p.strips = record(p.strips) && { fps: 10, ...p.strips, speeds: record(p.strips.speeds) ?? {} };
  p.specials = Array.isArray(p.specials) ? p.specials : [];
  p.godot_files = p.godot_files !== false;
  p.presets = (Array.isArray(p.presets) ? p.presets : []).map((v) => preset(v, newMode(p))).filter(Boolean);
  p.warnings = (Array.isArray(p.warnings) ? p.warnings : []).map(String);
  project = p;
  return p;
}

// The kinds of special values the server answered when one was put into the settings file.
export const setSpecials = (kinds) => { project.specials = kinds; };

// Whether the project has a feature ('rooms', 'moods', 'ramps', 'strips'); no feature named: always.
export const hasFeature = (feature, p = project) => !feature || !!p[feature];
