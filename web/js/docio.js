// Loading and saving documents through the API, plus the pure helpers the file UI shares:
// slugify (same rules as spritelib), paths, the list of game files an export writes, recent files.
// No dialogs here: ui/file-flow.js wraps these with the questions, recovery and save reports.

import * as api from './api.js';
import { createDoc, defaultExportSettings } from './doc.js';
import { docFromJson, snapshotDoc, encodeSnapshot } from './codec.js';
import { Palette } from './palette.js';
import { project } from './project.js';
import { VARIANT_SEP } from './variants.js';
import { loadJSON, saveJSON, plural } from './util.js';

// The sprite the editor starts with, in the project's size for it.
export function untitledDoc() {
  return createDoc(project.untitled.w, project.untitled.h, { layers: 1, exportSettings: { name: 'untitled' } });
}

// Loads the palette a doc uses (default: the project's), unless the editor already has it.
export async function ensurePalette(editor, path = project.palette) {
  if (editor.palette && editor.palette.path === path) return editor.palette;
  editor.palette = new Palette(await api.getPalette(path || null));
  editor.emit('color');
  return editor.palette;
}

// Opens a project file (.tqsprite, or .aseprite/.ase which the server converts) into the editor.
// Returns the API response ({path, doc, warnings, importedFrom, recovery, exists, strip, unlike}).
// load(path): gives that response (file-flow.js asks its questions about strips there); without one
// (cancelled) nothing opens and null is returned.
export async function openPath(editor, path, load = api.openFile) {
  const res = await load(path);
  if (!res) return null;
  const doc = await docFromJson(res.doc);
  doc.path = res.path;
  doc.importedFrom = res.importedFrom ?? null;
  doc.version = res.version ?? null; // of the file at doc.path; saves send it as `base`
  await ensurePalette(editor, doc.palettePath);
  editor.setDoc(doc);
  // An import keeps pointing at the .aseprite until it is saved, so a reload imports it again.
  setUrlFile(res.importedFrom ?? res.path);
  const warnings = [...(res.warnings ?? []), ...(doc.loadWarnings ?? [])];
  if (res.importedFrom) editor.status(`${project.strips && /\.png$/i.test(res.importedFrom) ? 'Opened' : 'Imported'} ${res.importedFrom}${warnings.length ? ` · ${plural(warnings.length, 'note')}` : ''}`, warnings.length ? 'warn' : 'info');
  else if (warnings.length) editor.status(warnings.join(' · '), 'warn');
  else editor.status(`Opened ${res.path}`);
  return res;
}

// PUTs the doc to the server (which normalizes, writes and exports) and marks the history saved
// at the state the PUT carried: the doc is copied synchronously before anything is awaited, so
// edits made while the request runs stay unsaved (dirty). When another doc is in the editor by
// the time the server answers, nothing in the editor changes and the result has `stale: true`.
// opts.base: the version the file on disk must still have (default: the version this doc was
// opened or last saved with, when saving to its own path; null = overwrite whatever is there).
// opts.renameFrom: a .tqsprite the server deletes after writing path (base is then its version).
// Throws ApiError with status 409 (body.version = the version on disk) when it changed.
export async function saveDoc(editor, path = editor.doc.path, opts = {}) {
  const doc = editor.doc;
  const hist = editor.history;
  const marker = hist.contentId;
  const snap = snapshotDoc(doc);
  const base = 'base' in opts ? opts.base : path === doc.path ? doc.version : null;
  const json = await encodeSnapshot(snap);
  const res = await api.saveSprite(path, json, base, opts.renameFrom ?? null);
  doc.path = res.path ?? path;
  doc.version = res.version ?? null;
  if (editor.doc !== doc || editor.history !== hist) return { ...res, stale: true };
  hist.markSaved(marker);
  setUrlFile(doc.path);
  editor.emit('saved', res);
  return res;
}

// Keeps ?file=<path> in the URL so a reload reopens the document.
export function setUrlFile(path) {
  const params = new URLSearchParams(location.search);
  params.delete('file');
  const rest = params.toString();
  const file = path ? 'file=' + encodeURIComponent(path).replace(/%2F/gi, '/') : '';
  const query = [file, rest].filter(Boolean).join('&');
  history.replaceState(null, '', location.pathname + (query ? '?' + query : '') + location.hash);
}

// ---------- names and paths ----------
export const NAME_RE = /^[a-z0-9_-]+$/;

// Same as spritelib.tqsprite.slugify: 'Background trees' -> 'background-trees', 'Metsä' -> 'metsa'.
export function slugify(name, fallback = 'layer') {
  const s = String(name ?? '').normalize('NFKD').replace(/\p{Mn}/gu, '').toLowerCase()
    .replace(/[^a-z0-9_]+/g, '-').replace(/^-+|-+$/g, '');
  return s || fallback;
}

export const baseName = (path) => String(path ?? '').split('/').pop();
export const dirName = (path) => String(path ?? '').split('/').slice(0, -1).join('/');
export const stemOf = (path) => baseName(path).replace(/\.[^.]*$/, '');
// A folder typed by the user: 'art/export/' -> 'art/export'; empty -> fallback.
export const cleanDir = (dir, fallback) => String(dir ?? '').trim().replace(/^\/+|\/+$/g, '') || fallback;
// The path of a res:// path in the project.
export const plainPath = (res) => String(res ?? '').replace(/^res:\/\//, '');
// {name, frames, glow} of a strip's file name, as spritelib/strips.py reads it, or null.
export function parseStrip(path) {
  const m = /^(.+?)(?:@(\d{1,9}))?(\.glow)?\.png$/.exec(baseName(path));
  return m && { name: m[1], frames: Math.max(1, Number(m[2] ?? 1)), glow: !!m[3] };
}
export const fileLabel = (doc) => (doc?.path ? baseName(doc.path) : 'Untitled');
// The export name a source file gets by default: art/Old Oak.tqsprite -> old-oak.
export const exportNameFor = (path) => slugify(stemOf(path ?? ''), 'sprite');

// Why the server would refuse an export folder ('' when it is fine; empty = the default folder).
// Mirrors spritelib/tqsprite.py path_problem and godot.export_folder; the folders the editor never
// writes are the project's skip_dirs, each a name in the project's root or a path deeper down
// (the editor's own folder). The messages give the project's own export folder as the example.
export function exportDirProblem(raw) {
  const dir = String(raw ?? '').trim();
  const like = project.export_dir;
  if (!dir) return '';
  if (/[\x00-\x1f\x7f]/.test(dir)) return 'The folder contains control characters';
  if (dir.includes('\\')) return `Use / between folders, like ${like}`;
  if (/^(\/|~|[A-Za-z]:)/.test(dir)) return `Use a folder inside the game project, like ${like} — not an absolute path`;
  const parts = dir.replace(/\/+$/, '').split('/');
  if (parts.includes('..')) return 'The folder must stay inside the game project (no ..)';
  if (parts.includes('.')) return `Leave out the ./ parts, like ${like}`;
  if (parts.some((p) => p.startsWith('.'))) return 'Hidden folders (names starting with a dot) are not allowed';
  const folded = parts.join('/').toLowerCase();
  const skipped = project.skip_dirs.find((s) => folded === s || folded.startsWith(`${s}/`));
  if (skipped) return `The editor never writes into ${parts.slice(0, skipped.split('/').length).join('/')}/ — choose another folder, like ${like}`;
  return '';
}

// The Glow layers of doc that shine in the game: those with a pixel in some frame.
const shining = (doc) => doc.layers.filter((l) => l.glow && l.exported && (l.cels ?? []).some((d) => d?.pixels.some((p) => p >>> 24)));

// The strips an export of doc writes under a name, mirroring spritelib/strips.py: name@4.png and,
// when anything shines, name@4.glow.png.
const stripFiles = (name, frames, glow) => ['', ...(glow ? ['.glow'] : [])].map((g) => `${name}${frames > 1 ? `@${frames}` : ''}${g}.png`);

// The game files an export of doc writes, mirroring spritelib/godot.py export():
// {mode, name, dir, dirRes, unitsRes, units: [{name, res, layers: [index], proposals: [index],
// front}], proposals: [layer name], scenes: [{name, front, res}], files: [res path], excluded:
// [{name, why}], light: res path or null, error}. error is set (and files empty) when the export would fail. A unit's
// .png and .tres are its res + the extension, in unitsRes: the export folder (dirRes) for a whole
// sprite, a folder in it named after the sprite for a room's layers. A unit's proposals are its
// layers whose proposals are flattened over their drawings (In game on); plan.proposals names
// them all. With a scene, layers mode writes <name>.tscn (the layers behind the characters) and,
// when some layers are marked front, <name>-front.tscn, both in dirRes. A room's Light layer is
// written as its light mask, <unitsRes>/light.png (plan.light). variants: [{name,
// exportName, files}], each color variant's files (also in files), named <name>@<variant>.
// A strip (mode 'strip', spritelib/strips.py) is one unit whose files are its PNGs, with glow: the
// names of the layers that shine; its variants are named <name>-<variant>.
export function exportPlan(doc, sourcePath = doc.path) {
  const ex = { ...defaultExportSettings(), ...doc.exportSettings };
  const mode = ['layers', 'strip'].includes(ex.mode) ? ex.mode : 'sprite';
  const name = String(ex.name ?? '').trim() || exportNameFor(sourcePath);
  const dir = cleanDir(ex.dir, project.export_dir);
  const dirRes = `res://${dir}`;
  const unitsRes = mode === 'layers' ? `${dirRes}/${name}` : dirRes;
  const plan = { mode, name, dir, dirRes, unitsRes, units: [], proposals: [], scenes: [], files: [], excluded: [], light: null, error: null };
  const exported = [];
  const strip = mode === 'strip';
  plan.glow = strip ? shining(doc).map((l) => l.name) : [];
  doc.layers.forEach((l, i) => {
    if (l.glow && l.exported && strip) {
      if (!plan.glow.includes(l.name)) plan.excluded.push({ name: l.name, why: 'Glow layer: nothing drawn yet' });
    } else if (l.glow) plan.excluded.push({ name: l.name, why: strip ? 'left out of the export' : 'Glow layer: only a strip has a glow' });
    else if (l.light) plan.excluded.push({ name: l.name, why: mode === 'layers' ? 'Light layer: the room’s light.png' : 'Light layer: only a room writes it' });
    else if (l.reference) plan.excluded.push({ name: l.name, why: 'guide layer' });
    else if (!l.exported) plan.excluded.push({ name: l.name, why: 'left out of the export' });
    else exported.push(i);
  });
  const inGame = (i) => !!doc.layers[i].proposal?.inGame;
  if (!NAME_RE.test(name)) {
    plan.error = `Export name "${name}" may only contain a-z, 0-9, - and _`;
  } else if (exportDirProblem(dir)) {
    plan.error = exportDirProblem(dir);
  } else if (!exported.length) {
    plan.error = 'Nothing to export: every layer is a guide layer or left out of the export';
  } else if (mode !== 'layers') {
    plan.units.push({ name, layers: exported });
  } else {
    const seen = new Map();
    for (const i of exported) {
      const unit = `${name}-${slugify(doc.layers[i].name)}`;
      if (seen.has(unit)) {
        plan.error = `Layers "${seen.get(unit)}" and "${doc.layers[i].name}" would both export as ${unit}; rename one of them`;
        break;
      }
      seen.set(unit, doc.layers[i].name);
      plan.units.push({ name: unit, layers: [i], front: !!doc.layers[i].front });
    }
  }
  const names = (doc.variants ?? []).map((v) => v.name);
  const clash = ex.scene && plan.units.some((u) => u.front) && names.find((n) => names.includes(`${n}-front`));
  if (clash) {
    plan.error = `Color variants "${clash}" and "${clash}-front" would both write ${name}${VARIANT_SEP}${clash}-front.tscn; rename one of them`;
  }
  if (plan.error) {
    plan.units = [];
    plan.variants = [];
    return plan;
  }
  plan.proposals = exported.filter(inGame).map((i) => doc.layers[i].name);
  if (strip) {
    const files = (n) => stripFiles(n, doc.frames?.length ?? 1, plan.glow.length).map((f) => `${dirRes}/${f}`);
    plan.units[0].files = files(name);
    plan.variants = names.map((n) => ({ name: n, exportName: `${name}-${n}`, files: files(`${name}-${n}`) }));
    plan.files = [...plan.units[0].files, ...plan.variants.flatMap((v) => v.files)];
    return plan;
  }
  for (const u of plan.units) {
    u.proposals = u.layers.filter(inGame);
    u.res = `${unitsRes}/${u.name}`;
    plan.files.push(`${u.res}.png`, `${u.res}.tres`);
  }
  if (ex.scene) {
    plan.scenes.push({ name, front: false, res: `${dirRes}/${name}.tscn` });
    if (plan.units.some((u) => u.front)) plan.scenes.push({ name: `${name}-front`, front: true, res: `${dirRes}/${name}-front.tscn` });
  }
  for (const s of plan.scenes) plan.files.push(s.res);
  // Color variants: the same files again under <name>@<variant> (a room's folder too).
  plan.variants = (doc.variants ?? []).map((v) => {
    const vn = `${name}${VARIANT_SEP}${v.name}`;
    const res = (unit) => (mode === 'layers' ? `${dirRes}/${vn}/${vn}${unit.slice(name.length)}` : `${dirRes}/${vn}`);
    const files = plan.units.flatMap((u) => [`${res(u.name)}.png`, `${res(u.name)}.tres`]);
    files.push(...plan.scenes.map((s) => `${dirRes}/${vn}${s.name.slice(name.length)}.tscn`));
    plan.files.push(...files);
    return { name: v.name, exportName: vn, files };
  });
  if (mode === 'layers' && doc.layers.some((l) => l.light)) { // one mask for the room and its variants
    plan.light = `${unitsRes}/light.png`;
    plan.files.push(plan.light);
  }
  return plan;
}

// ---------- recent files ----------
const RECENT_KEY = 'tq-sprite.recent';

// Most recent first, one entry per path.
function pushRecent(list, path, time = Date.now(), max = 8) {
  const rest = (Array.isArray(list) ? list : []).filter((e) => e && typeof e.path === 'string' && e.path !== path);
  return [{ path, time }, ...rest].slice(0, max);
}

export function loadRecent() {
  const list = loadJSON(RECENT_KEY, []);
  return Array.isArray(list) ? list.filter((e) => e && typeof e.path === 'string') : [];
}

export function rememberRecent(path) {
  if (path) saveJSON(RECENT_KEY, pushRecent(loadRecent(), path));
}

// A file that is gone (renamed) leaves the list.
export function forgetRecent(path) {
  const list = loadRecent();
  if (list.some((e) => e.path === path)) saveJSON(RECENT_KEY, list.filter((e) => e.path !== path));
}
