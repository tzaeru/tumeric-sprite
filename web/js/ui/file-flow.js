// Save, open, new and recovery: everything between the editor and the files on disk.
//
// Save (Ctrl+S) asks for a name when the doc has none and before an import replaces an existing
// .tqsprite, then emits 'before-save' (floating pixels drop) and PUTs a copy of the doc taken
// right then: edits made while the request runs stay unsaved. A save asked for while one runs
// queues one follow-up save of the latest state, so "Save" always means "what I see now".
// The PUT carries the file version the doc was opened or last saved with; when the file changed
// on disk since (another tab, a git checkout) the server answers 409 and the user chooses:
// overwrite it, open the version on disk (keeping their changes as a recovery copy, or not), or
// cancel. Open/New go through guardUnsaved() (Save / Discard / Cancel).
//
// Save as… (Ctrl+Shift+S) goes through the same queue: it saves the doc under another path, as a
// copy (with its own game files) or as a rename, where the server deletes the old .tqsprite and
// those of its game files that the new export does not write and nothing uses (see askSaveAs).
// The export name it needs is set as an undoable step right before the PUT, and undone again
// when nothing was saved. A rename sends the old file's version: when that file changed on disk,
// the same question as for a save offers to rename anyway or to open the version on disk.
//
// Recovery: unsaved work is posted to /api/recovery every 20 s and when the tab is hidden
// (untitled docs under UNTITLED_KEY, since the server keys copies by path). It includes floating
// pixels without dropping them. Opening a file with a copy offers to restore it; "Not now" keeps
// the copy: nothing is posted over it until the user decides, and saving asks before the server
// deletes it. Each copy says which tab made it from which file version (`tqRecovery`), and the
// question mentions another tab or an older file version. Limitation: copies are per path, so
// two tabs editing the same file (or two untitled docs) share one and the newest post wins; a tab
// re-posts its unsaved work every minute, so a copy that another tab's save or discard deleted
// comes back.
//
// A New sprite has a path but no file until its first save; this tab keeps its blank template
// (sessionStorage), so a reload starts it again instead of failing to open the missing file.
//
// The save report (top bar status + details popover) also carries what the export means for
// Godot: scene problems (shown first, and the popover opens when new ones appear), files left as
// they are because they were edited in Godot (Regenerate), the old files of earlier exports
// (Delete unused old files) and, for rooms, "Add to room scene…".
//
// Strips (project.strips): a link to a strip opens its sprite, and a question comes first when the
// game's picture is not what that sprite makes, or has colors the palette does not have. An export
// that would replace pictures somebody else made writes nothing and says which (`foreign`):
// settle() asks once, and after "Not now" the report keeps a Replace… button.

import * as api from '../api.js';
import * as shortcuts from '../shortcuts.js';
import { docFromJson, snapshotDoc, encodeSnapshot } from '../codec.js';
import { strokeActive } from '../tools/index.js';
import { pixelsWithFloating } from '../selection.js';
import {
  openPath, saveDoc, setUrlFile, rememberRecent, forgetRecent, baseName, dirName, fileLabel, exportNameFor, parseStrip,
  plainPath,
} from '../docio.js';
import { ICONS } from '../icons.js';
import { plural, openErrorText } from '../util.js';
import { setSaveStatus } from './topbar.js';
import { ask, askReplace, formatTime } from './dialog-base.js';
import { askSavePath, askSaveAs, openNewDialog } from './dialog-new.js';
import { openRoomDialog } from './dialog-room.js';
import { $, h } from './dom.js';

const RECOVERY_INTERVAL = 20000;
const RECOVERY_REFRESH = 60000; // unchanged unsaved work is posted again this often
export const UNTITLED_KEY = 'untitled-recovery~.tqsprite'; // recovery path of untitled docs
const NEW_PREFIX = 'tq-sprite.new:'; // sessionStorage: blank templates of never-saved New sprites

let ed;
let saving = null; // the save in progress
let queued = null; // the one follow-up save asked for while it runs
let lastReport = null; // {text, kind, details} of the last save, shown again when clean
// doc -> {confirmReplace: path, isNew, deferred: {key, mtime} (a recovery copy kept by "Not
// now"), discarded (its changes were thrown away: post no recovery for it), notNow (the pictures
// that stay in the game for now, see settle)}
const meta = new WeakMap();
const recovery = { doc: null, key: null, id: null, time: 0, busy: null }; // what was posted last

const docMeta = (doc) => {
  if (!meta.has(doc)) meta.set(doc, {});
  return meta.get(doc);
};

const recoveryKey = (doc) => doc.path || UNTITLED_KEY;

// This tab's id (survives reloads of the tab), written into recovery copies.
const TAB = (() => {
  const make = () => Math.random().toString(36).slice(2, 10);
  try {
    let id = sessionStorage.getItem('tq-sprite.tab');
    if (!id) sessionStorage.setItem('tq-sprite.tab', (id = make()));
    return id;
  } catch {
    return make();
  }
})();

// ---------- save ----------
// Resolves to the PUT response, or null when nothing was saved (cancelled or failed). A save
// asked for while another runs waits for it and then saves the latest state (once for all such
// requests).
export function save() {
  if (!saving) return startSave();
  const next = () => {
    queued = null;
    return startSave();
  };
  queued ??= saving.then(next, next);
  return queued;
}

function startSave(run = doSave) {
  const p = run().finally(() => { if (saving === p) saving = null; });
  saving = p;
  return p;
}

// Save as…: waits for the saves in progress (the doc's version and export settings come from the
// last one), then asks for the new path. Resolves like save().
export async function saveAs() {
  while (saving) await saving.catch(() => {});
  return startSave(doSaveAs);
}

async function doSave() {
  const doc = ed.doc;
  if (!doc) return null;
  if (strokeActive()) {
    ed.status('Finish the stroke before saving', 'warn');
    return null;
  }
  const m = docMeta(doc);
  let path = doc.path;
  if (!path) {
    const chosen = await askSavePath(ed);
    if (!chosen || ed.doc !== doc) return null;
    path = chosen.path;
    if (!doc.exportSettings.name || doc.exportSettings.name === 'untitled') {
      ed.history.change('Name the export', () => {
        doc.exportSettings = { ...doc.exportSettings, name: exportNameFor(path) };
      });
    }
    m.isNew = true;
  }
  if (m.confirmReplace === path || m.isNew) {
    const exists = m.confirmReplace === path || !!(await fileEntry(path));
    const detail = m.confirmReplace === path
      ? `Saving replaces it with this import of ${doc.importedFrom}. ${baseName(doc.importedFrom)} itself is never changed.`
      : 'Saving replaces it with this sprite.';
    if (exists && !(await askReplace(path, detail))) {
      ed.status('Not saved');
      return null;
    }
  }
  if (m.deferred?.key === path && !(await confirmDeleteDeferred(m.deferred, path))) {
    ed.status('Not saved — the older unsaved copy is kept');
    return null;
  }
  await recovery.busy; // a recovery post landing after the save would resurrect the copy
  if (ed.doc !== doc) return null;
  if (strokeActive() || ed.history.inGroup) {
    ed.status('Finish the stroke before saving', 'warn');
    return null;
  }
  return put(doc, path);
}

async function doSaveAs() {
  const doc = ed.doc;
  if (!doc) return null;
  if (!doc.path) return doSave(); // nothing to save "as" yet: the first save asks for a name
  if (strokeActive()) {
    ed.status('Finish the stroke before saving', 'warn');
    return null;
  }
  const m = docMeta(doc);
  const from = doc.path;
  // Only the .tqsprite this doc was opened from or saved to can be renamed: not one an unsaved
  // import would replace, nor a New sprite's path that has no file yet.
  const canRename = !!doc.version && !m.isNew && m.confirmReplace !== from;
  const chosen = await askSaveAs(ed, { canRename });
  if (!chosen || ed.doc !== doc) return null;
  const { path, rename } = chosen;
  if (await fileEntry(path)) {
    const detail = rename ? `Saving replaces it with this sprite and deletes ${baseName(from)}.` : 'Saving replaces it with this sprite.';
    if (!(await askReplace(path, detail))) {
      ed.status('Not saved');
      return null;
    }
  }
  // The server deletes the recovery copies of the paths it writes or deletes.
  const kept = m.deferred?.key;
  if ((kept === path || (rename && kept === from)) && !(await confirmDeleteDeferred(m.deferred, kept))) {
    ed.status('Not saved — the older unsaved copy is kept');
    return null;
  }
  await recovery.busy;
  if (ed.doc !== doc) return null;
  if (strokeActive() || ed.history.inGroup) {
    ed.status('Finish the stroke before saving', 'warn');
    return null;
  }
  const named = nameExport(doc, path, chosen.exportName);
  const revert = () => { if (named && ed.doc === doc) ed.history.discard(named); };
  return put(doc, path, rename ? { base: doc.version, renameFrom: from, revert } : { revert });
}

// Gives doc the export name a save to path must use, as an undoable step, unless it already
// comes to that. Returns the history entry, or null when nothing changed.
function nameExport(doc, path, name) {
  if ((String(doc.exportSettings.name ?? '').trim() || exportNameFor(path)) === name) return null;
  ed.history.change('Name the export', () => {
    doc.exportSettings = { ...doc.exportSettings, name };
  });
  return ed.history.undoStack.at(-1);
}

// Saves doc (the current doc; floating pixels drop first) to path. opts: base (see
// docio.saveDoc), renameFrom (a rename: the .tqsprite the server deletes; base is its version)
// and revert() (called when nothing was saved and doc stays: undoes what the save set up).
async function put(doc, path, opts = {}) {
  const { renameFrom = null } = opts;
  const m = docMeta(doc);
  const prevPath = doc.path;
  const prevKey = recoveryKey(doc);
  ed.emit('before-save');
  setSaveStatus('Saving…', 'busy');
  let res;
  try {
    res = await saveDoc(ed, path, 'base' in opts ? { base: opts.base, renameFrom } : { renameFrom });
  } catch (e) {
    if (ed.doc !== doc) return null;
    if (e?.status === 409) return conflict(doc, path, e, opts);
    opts.revert?.();
    const msg = e?.message ?? String(e);
    lastReport = null;
    setSaveStatus('Save failed', 'error', { error: msg, title: `Could not save ${path}` }, true);
    ed.status(`Save failed: ${msg}`, 'error');
    return null;
  }
  forgetNew(path);
  if (prevPath) forgetNew(prevPath); // a New sprite saved under another name
  rememberRecent(res.path ?? path);
  if (renameFrom) forgetRecent(renameFrom);
  if (res.stale) return res; // another doc is open now: leave its state alone
  m.confirmReplace = null;
  m.isNew = false;
  if (m.deferred && [path, renameFrom].includes(m.deferred.key)) m.deferred = null; // the server deleted that copy
  // An untitled doc's copy is not the saved file's: delete it (unless "Not now" kept it).
  if (prevKey !== recoveryKey(doc) && m.deferred?.key !== prevKey) api.deleteRecovery(prevKey).catch(() => {});
  recovery.doc = null;
  report(res, prevPath);
  if (banner && banner.res.path !== doc.path) hideBanner(); // saved as another file
  updateBanner();
  if (res.export) res.export = await settle(doc, res.export);
  return res;
}

// The answer of an export (ex), after asking about the pictures in the game that doc did not make,
// if there are any: Replace exports again with them allowed. Asks once a session, or again when
// insist is set or they are others.
async function settle(doc, ex, insist = false) {
  if (!ex.foreign?.length || ed.doc !== doc) return ex;
  const m = docMeta(doc);
  const key = JSON.stringify(ex.foreign);
  if (m.notNow === key && !insist) return ex;
  const many = ex.foreign.length > 1;
  const choice = await ask({
    title: many ? 'Replace the game’s pictures?' : 'Replace the game’s picture?',
    icon: 'warn',
    message: h('span', {}, 'The sprite is saved. To show it, the game’s ', many ? 'files have' : 'file has', ' to be replaced:'),
    detail: [h('ul', { class: 'fr-list' }, ex.foreign.map((f) => h('li', {}, h('code', {}, plainPath(f.file)), ` — ${f.why}`))),
      h('p', {}, `A copy of the old ${many ? 'pictures' : 'picture'} is kept, and from then on saving writes ${many ? 'these files' : 'this file'} without asking.`)],
    buttons: [
      { label: 'Not now', value: null },
      { label: 'Replace', value: 'replace', kind: 'primary', default: true },
    ],
    cls: 'dlg-foreign',
    width: 520,
  });
  if (ed.doc !== doc) return ex;
  m.notNow = choice === 'replace' ? null : key;
  if (choice !== 'replace') {
    ed.status('The game still shows the old picture — Replace… in the save details puts this one there', 'warn');
    return ex;
  }
  const r = await exportAnswer(doc.path, null, true);
  if (ed.doc === doc) {
    reportExport(doc, r, `Exported ${doc.path}`);
    if (!r.error) ed.status(`The game has ${r.files.map(baseName).join(' and ')} now${r.copies?.length ? ' — the old picture is kept (see the save details)' : ''}`);
  }
  return r;
}

async function fileEntry(path) {
  try {
    const { files } = await api.listFiles();
    return files.find((f) => f.path === path) ?? null;
  } catch {
    return null;
  }
}

// The file changed on disk since this doc was opened or saved (status 409): path, or for a
// rename the file it deletes (opts.renameFrom). opts: those of put().
async function conflict(doc, path, err, opts = {}) {
  const file = opts.renameFrom ?? path;
  const notSaved = () => setSaveStatus('Not saved', 'warn', { error: `${file} changed on disk since it was opened here`, title: 'Not saved' });
  lastReport = null;
  notSaved();
  const choice = await ask({
    title: 'The file changed on disk',
    icon: 'warn',
    message: h('span', {}, h('code', {}, file), ' changed on disk since you opened it.'),
    detail: opts.renameFrom
      ? 'Another editor tab or a git checkout may have written it. Renaming deletes it, and those changes with it. Rename anyway, or open the version that is on disk now?'
      : 'Another editor tab or a git checkout may have written it. Replace it with what you see here, or open the version that is on disk now?',
    buttons: [
      { label: 'Open the version on disk', value: 'disk', left: true },
      { label: 'Cancel', value: null, default: true },
      { label: opts.renameFrom ? 'Rename anyway' : 'Overwrite with my version', value: 'overwrite', kind: 'danger' },
    ],
    cls: 'dlg-conflict',
    width: 500,
  });
  if (ed.doc !== doc) return null;
  if (choice === 'overwrite') return put(doc, path, { ...opts, base: err?.body?.version ?? null });
  opts.revert?.();
  if (choice === 'disk') {
    await openDiskVersion(doc, file);
  } else {
    notSaved();
    ed.status(`Not saved: ${file} changed on disk — save again to choose what to keep`, 'warn');
  }
  return null;
}

// Replaces doc with the file on disk, after asking whether to keep doc's changes as its
// recovery copy (offered when the file is opened again) or to discard them.
async function openDiskVersion(doc, path) {
  const choice = await ask({
    title: 'Open the version on disk?',
    message: h('span', {}, 'Your changes to ', h('b', {}, baseName(path)), ' are not in it.'),
    detail: 'Keep them as an unsaved copy (opening the file again offers to restore it), or discard them.',
    buttons: [
      { label: 'Discard my changes', value: 'discard', kind: 'danger', left: true },
      { label: 'Cancel', value: null },
      { label: 'Keep them as a recovery copy', value: 'keep', kind: 'primary', default: true },
    ],
    width: 480,
  });
  if (!choice || ed.doc !== doc) {
    ed.status('Not saved');
    return;
  }
  const m = docMeta(doc);
  m.discarded = true; // no more recovery posts for this doc
  await recovery.busy;
  try {
    if (choice === 'keep') await api.putRecovery(path, await recoveryJson(doc));
    else await api.deleteRecovery(path);
  } catch (e) {
    m.discarded = false;
    ed.status(`Could not ${choice === 'keep' ? 'keep a copy of your changes' : 'discard the unsaved copy'}: ${e.message}`, 'error');
    return;
  }
  const res = await openFile(path, { guard: false, recovery: choice === 'keep' ? 'defer' : 'offer' }).catch(() => null);
  if (res && choice === 'keep') {
    ed.status(`Opened the version on disk — your changes are kept as an unsaved copy: open ${baseName(path)} again to restore them`, 'warn');
  }
}

// "Not now" kept an older recovery copy of path; the server deletes it when path is saved.
async function confirmDeleteDeferred(deferred, path) {
  const choice = await ask({
    title: 'Delete the older unsaved copy?',
    icon: 'warn',
    message: h('span', {}, 'Unsaved work on ', h('b', {}, baseName(path)), ` from ${formatTime(deferred.mtime)} is still kept.`),
    detail: 'Saving replaces the file with what you see now and deletes that copy. To restore it instead, cancel and open the file again.',
    buttons: [
      { label: 'Cancel', value: null },
      { label: 'Save and delete the copy', value: 'save', kind: 'danger primary', default: true },
    ],
  });
  return choice === 'save';
}

// The details of a save or export report (title: what was done; ex: the export answer or null),
// with the parts that concern Godot (see the top of this file).
function reportDetails(doc, title, ex, warnings = ex?.warnings ?? []) {
  return {
    title,
    time: Date.now(),
    files: ex?.files ?? [],
    warnings,
    error: ex?.error ?? null,
    problems: ex?.usage_problems ?? [],
    edited: ex?.edited ?? [],
    stale: ex?.stale ?? [],
    staleResult: null,
    path: doc.path,
    room: canAddToRoom(doc),
    strip: doc.exportSettings?.mode === 'strip',
    foreign: ex?.foreign ?? [],
    removed: ex?.removed ?? [],
    copies: ex?.copies ?? [],
    actions: { regenerate, deleteStale: deleteStaleFiles, addToRoom, replace: exportNow },
  };
}

// " · 1 problem in Godot · 1 kept (edited in Godot) · 2 old files · 1 old file kept · 1 warning"
// for the status text, and whether it is a warning. (deleteStaleFiles takes these apart again.)
function noteText(details) {
  const n = (k) => details[k]?.length ?? 0;
  const kept = details.renamed?.kept?.length ?? 0; // after a rename, old files something uses
  const text = [
    n('foreign') && 'not in the game yet',
    n('problems') && `${plural(n('problems'), 'problem')} in Godot`,
    n('edited') && `${n('edited')} kept (edited in Godot)`,
    n('stale') && plural(n('stale'), 'old file'),
    kept && `${plural(kept, 'old file')} kept`,
    n('warnings') && plural(n('warnings'), 'warning'),
  ].filter(Boolean).map((t) => ` · ${t}`).join('');
  return { text, warn: !!text };
}

// Shows a report; the details open by themselves on an export error and on scene problems that
// the previous report did not have.
function showReport(report, forceOpen = false) {
  const before = new Set((lastReport?.details?.problems ?? []).map((p) => p.text));
  const fresh = (report.details.problems ?? []).some((p) => !before.has(p.text));
  lastReport = report;
  setSaveStatus(report.text, report.kind, report.details, forceOpen || !!report.details.error || fresh);
}

// Reports the answer of a save; from: the doc's path before it (Save as… names the new file).
function report(res, from = res.path) {
  const ex = res.export;
  const warnings = [...(res.warnings ?? []), ...(ex?.warnings ?? [])];
  const renamed = res.renamed ?? null;
  const head = renamed ? `Renamed to ${baseName(res.path)}` : from && from !== res.path ? `Saved as ${baseName(res.path)}` : 'Saved';
  const done = renamed ? `Renamed ${renamed.from} to ${res.path}` : `Saved ${res.path}`;
  const details = reportDetails(ed.doc, done, ex, warnings);
  details.renamed = renamed;
  const notes = noteText(details);
  if (!ex) {
    details.note = 'Export on save is off (turn it on in Game export…).';
    showReport({ text: head, kind: warnings.length ? 'warn' : 'ok', details });
    if (renamed) ed.status(done);
  } else if (ex.error) {
    showReport({ text: `${head} · export failed`, kind: 'error', details });
    ed.status(`${renamed ? done : 'Saved'}, but the export failed: ${ex.error}`, 'error');
  } else {
    const n = ex.files.length;
    showReport({ text: `${head}${details.foreign.length ? '' : ` · exported ${plural(n, 'file')}`}${notes.text}`, kind: notes.warn ? 'warn' : 'ok', details });
    ed.status(details.problems.length ? `${done} — ${plural(details.problems.length, 'Godot scene problem')}: see the save details`
      : `${done}${n ? ` and exported ${plural(n, 'file')}` : ''}`, notes.warn ? 'warn' : 'info');
  }
}

// Reports the answer of POST /api/export for doc (title: what was done).
function reportExport(doc, r, title, forceOpen = false) {
  const n = r.files?.length ?? 0;
  const details = reportDetails(doc, title, r);
  const notes = noteText(details);
  showReport(r.error
    ? { text: 'Export failed', kind: 'error', details }
    : { text: `${details.foreign.length ? 'Not exported' : `Exported ${plural(n, 'file')}`}${notes.text}`, kind: notes.warn ? 'warn' : 'ok', details }, forceOpen);
  if (r.error) ed.status(`Export failed: ${r.error}`, 'error');
}

// POST /api/export; a request that fails comes back as an export error.
const exportAnswer = (path, regenerateFile = null, replace = false) => api.exportSprite(path, regenerateFile, replace)
  .catch((e) => ({ files: [], warnings: [], error: e.message }));

// Writes the game files now. The export reads the saved file, so unsaved changes are saved first
// (which exports by itself when "export on every save" is on). Resolves to {files, warnings,
// error, stale, edited, usage_problems} or null when the save was cancelled or failed.
export async function exportNow() {
  if (!ed.doc) return null;
  await queued; // a save in progress may not have written the file yet
  await saving;
  const doc = ed.doc;
  if (!doc.path || ed.history.dirty || docMeta(doc).isNew || docMeta(doc).confirmReplace) {
    const res = await save();
    if (!res || ed.doc !== doc) return null;
    if (res.export) return res.export;
  }
  setSaveStatus('Exporting…', 'busy');
  const r = await exportAnswer(doc.path);
  if (ed.doc !== doc) return r;
  reportExport(doc, r, `Exported ${doc.path}`);
  return settle(doc, r, true);
}

// Overwrites a game file that was edited in Godot (it keeps its UID) by exporting the saved
// sprite again with it allowed. Resolves to the export answer.
export async function regenerate(file) {
  const doc = ed.doc;
  if (!doc?.path) return null;
  await queued;
  await saving;
  const r = await exportAnswer(doc.path, file);
  if (ed.doc !== doc) return r;
  if (!r.error) ed.status(`Regenerated ${baseName(file)}`);
  reportExport(doc, r, `Regenerated ${baseName(file)} · exported ${doc.path}`, true);
  return r;
}

// Deletes the old files of earlier exports that nothing uses (the server checks again that each
// is this sprite's own and unused). Updates the save report; resolves to {deleted, kept}.
export async function deleteStaleFiles(files) {
  const doc = ed.doc;
  if (!doc?.path) return null;
  const r = await api.deleteStale(doc.path, files);
  if (ed.doc !== doc) return r;
  const n = r.deleted.length;
  ed.status(n ? `Deleted ${plural(n, 'old file')}${r.kept.length ? ` · ${r.kept.length} still used` : ''}`
    : 'Nothing deleted: the old files are still used', n ? 'info' : 'warn');
  if (lastReport?.details?.path === doc.path) {
    const d = lastReport.details;
    const gone = new Set(r.deleted);
    d.stale = (d.stale ?? []).filter((f) => !gone.has(f));
    // A deleted file had no users left, so what used it is fixed.
    d.problems = (d.problems ?? []).filter((p) => !(p.kind === 'stale' && gone.has(p.file)));
    d.staleResult = r;
    const notes = noteText(d);
    lastReport.text = lastReport.text.split(' · ').filter((t) => !/^(not in the game yet$|\d+ (problems? in Godot|kept \(|old files?( kept)?$|warnings?$))/.test(t)).join(' · ') + notes.text;
    if (lastReport.kind === 'warn' && !notes.warn) lastReport.kind = 'ok';
    setSaveStatus(lastReport.text, lastReport.kind, d, true);
  }
  return r;
}

// Whether doc can be added to a room scene: a room sprite (layers mode) that writes a scene, in a
// project that says how its room scenes are made (project.rooms).
function canAddToRoom(doc) {
  return !!ed.project.rooms && !!doc && doc.exportSettings?.mode === 'layers' && !!doc.exportSettings?.scene;
}

// "Add to room scene…": exports first, saving when needed (the scene files must exist and be
// current), then asks which room. Resolves to the server's answer or null.
export async function addToRoom() {
  const doc = ed.doc;
  if (!canAddToRoom(doc)) {
    ed.status('Only a room sprite (Game export: each layer separately, with a scene) can be added to a room scene', 'warn');
    return null;
  }
  const r = await exportNow(); // writes nothing when the files are up to date
  if (!r || r.error || ed.doc !== doc) return null;
  return openRoomDialog(ed, doc.path);
}

// ---------- unsaved changes ----------
// true = go ahead (nothing to lose, saved, or discarded); false = cancelled.
export async function guardUnsaved() {
  if (!ed.doc || !ed.history?.dirty) return true;
  const choice = await ask({
    title: 'Save changes?',
    message: h('span', {}, h('b', {}, fileLabel(ed.doc)), ' has unsaved changes.'),
    detail: 'Discarding them cannot be undone.',
    buttons: [
      { label: 'Discard changes', value: 'discard', kind: 'danger', left: true },
      { label: 'Cancel', value: null },
      { label: 'Save', value: 'save', kind: 'primary', default: true },
    ],
  });
  if (choice === 'save') return !!(await save());
  if (choice === 'discard') {
    const doc = ed.doc;
    const m = docMeta(doc);
    const key = recoveryKey(doc);
    m.discarded = true; // the interval must not post it again before the next doc replaces it
    await recovery.busy; // a post still in flight would bring the discarded work back
    if (m.deferred?.key !== key) await api.deleteRecovery(key).catch(() => {});
    recovery.doc = null;
    return true;
  }
  return false;
}

// ---------- open / new ----------
// Opens a project file (after the unsaved-changes guard). Resolves to the open response or null.
// A missing .tqsprite that this tab created and never saved starts again from its template; a
// recovery copy of a missing file is offered. opts.recovery: 'offer' (ask about a recovery copy)
// or 'defer' (keep it for later without asking). opts.picture: a strip itself, also when it has a
// sprite. opts.link: the page was opened with this file (main.js), so a strips project says in a
// dialog that it is not there.
export async function openFile(path, { guard = true, recovery: onRecovery = 'offer', picture = false, link = false } = {}) {
  if (guard && !(await guardUnsaved())) return null;
  const prev = ed.doc;
  let res;
  try {
    res = await openPath(ed, path, (p) => askingOpen(p, picture));
  } catch (e) {
    if (prev && ed.doc === prev) docMeta(prev).discarded = false; // still here: keep it safe
    if (e.status === 404 && path.endsWith('.tqsprite') && (await startUnsaved(path, e.body?.recovery ?? null))) return null;
    ed.status(openErrorText(path, e.message), 'error');
    if (link && e.status === 404 && ed.project.strips) offerMissing(path);
    throw e;
  }
  if (!res) return null;
  afterOpen(res, onRecovery);
  return res;
}

// GET /api/open with the questions a strip may need (see the top of this file). null: cancelled.
async function askingOpen(path, picture) {
  let res = await api.openFile(path, { picture });
  if (res.strip?.differs) {
    const png = baseName(res.strip.path);
    const choice = await ask({
      title: 'Which one do you want to work on?',
      icon: 'info',
      message: h('span', {}, h('code', {}, png), ' in the game is not what ', h('code', {}, res.path), ' makes.'),
      detail: `Another program may have changed the picture since, or the sprite was saved without exporting it. Whichever you open, nothing is replaced before you save${
        res.recovery ? '. (There is unsaved work on the sprite, too.)' : '.'}`,
      buttons: [
        { label: 'Cancel', value: null, left: true },
        { label: `Open the game’s ${png}`, value: 'picture' },
        { label: `Open ${baseName(res.path)}`, value: 'sprite', kind: 'primary', default: true },
      ],
      cls: 'dlg-which',
      width: 560,
    });
    if (!choice) return null;
    if (choice === 'picture') res = await api.openFile(path, { picture: true });
  }
  if (!res.unlike) return res;
  const { remapped, colors, semi } = res.unlike;
  const has = [remapped && `${plural(remapped, 'pixel')} in ${plural(colors.length, 'color')} that the palette does not have`,
    semi && `${plural(semi, 'half-transparent pixel')}`].filter(Boolean).join(' and ');
  const choice = await ask({
    title: 'Keep its colors?',
    icon: 'info',
    message: h('span', {}, h('code', {}, baseName(res.importedFrom)), ` has ${has}.`),
    detail: [
      colors.length ? h('div', { class: 'un-colors' }, colors.slice(0, 24).map((c) => h('span', { class: 'un-color', style: { background: c }, title: c })),
        colors.length > 24 ? h('span', { class: 'muted' }, ` and ${colors.length - 24} more`) : null) : null,
      h('p', {}, `Keep them, and saving gives the same picture back. Or change them to the nearest palette colors${semi ? ', where a half-transparent pixel becomes either solid or empty' : ''}.`),
    ].filter(Boolean),
    buttons: [
      { label: 'Cancel', value: null, left: true },
      { label: 'Change to palette colors', value: 'snap' },
      { label: 'Keep as they are', value: 'keep', kind: 'primary', default: true },
    ],
    cls: 'dlg-unlike',
    width: 520,
  });
  if (!choice) return null;
  return choice === 'snap' ? api.openFile(path, { picture: true, snap: true }) : res;
}

// The page was opened with a file that is not there: says so and, for a strip, offers to draw it.
async function offerMissing(path) {
  const strip = /\.png$/i.test(path) ? parseStrip(path) : null;
  const folder = dirName(path);
  const choice = await ask({
    title: `${baseName(path)} is not there`,
    icon: 'warn',
    message: h('span', {}, 'The project has no ', h('code', {}, path), strip ? ', and no sprite or strip called ' : '', strip ? h('b', {}, strip.name) : '', '.'),
    detail: `This editor works on ${ed.project.name} (${ed.project.root}).${strip ? ' If it is still to be made, start it here: it is saved under that name.' : ''}`,
    buttons: [
      { label: 'Open another…', value: 'open', left: true },
      { label: 'Close', value: null, default: !strip },
      strip ? { label: `Draw ${strip.name}…`, value: 'new', kind: 'primary', default: true } : null,
    ].filter(Boolean),
    cls: 'dlg-missing',
    width: 520,
  });
  if (choice === 'open') shortcuts.run('file.open', { source: 'button' });
  if (choice === 'new') openNewDialog(ed, { name: strip.name, folder, frames: strip.frames });
}

// Puts a freshly created doc in the editor. It has a path but no file until the first save.
export function startDoc(doc) {
  ed.setDoc(doc);
  docMeta(doc).isNew = true;
  setUrlFile(doc.path);
  rememberNew(doc);
  setSaveStatus(doc.path ? 'Not saved yet' : '', 'info');
  hideBanner();
}

function afterOpen(res, onRecovery = 'offer') {
  docMeta(ed.doc).confirmReplace = res.importedFrom && res.exists ? res.path : null;
  rememberRecent(res.importedFrom ?? res.path);
  if (res.importedFrom) showBanner(res);
  else hideBanner();
  if (!res.recovery) return;
  if (onRecovery === 'defer') docMeta(ed.doc).deferred = { key: res.path, mtime: res.recovery.mtime };
  else offerRecovery(res.path, res.recovery, res);
}

// path does not exist (404). True when it was handled: a New sprite of this tab that was never
// saved starts again (blank) and a recovery copy is offered on top.
async function startUnsaved(path, rec) {
  let json = loadNew(path);
  let recJson = null;
  if (!json && rec) {
    try {
      recJson = await api.getRecovery(path);
      json = blankOf(recJson);
    } catch { /* deleted meanwhile */ }
  }
  if (!json) return false;
  try {
    const doc = await docFromJson(json);
    doc.path = path;
    startDoc(doc);
  } catch {
    return false;
  }
  ed.status(`${baseName(path)} is not saved yet — Save (Ctrl+S) writes it`);
  if (rec) offerRecovery(path, rec, null, recJson);
  return true;
}

// The same canvas, frames, layers and settings without any drawing.
const blankOf = (json) => ({
  ...json,
  layers: (json.layers ?? []).map((l) => ({ ...l, cels: (l.cels ?? []).map(() => null), drawings: [] })),
});

function rememberNew(doc) {
  if (!doc.path) return;
  const snap = snapshotDoc(doc);
  if (snap.layers.some((l) => l.drawings.length)) return; // only blank docs are templates
  try { sessionStorage.setItem(NEW_PREFIX + doc.path, JSON.stringify(snap)); } catch { /* storage off: no template */ }
}

function loadNew(path) {
  try { return JSON.parse(sessionStorage.getItem(NEW_PREFIX + path) ?? 'null'); } catch { return null; }
}

function forgetNew(path) {
  try { sessionStorage.removeItem(NEW_PREFIX + path); } catch { /* nothing to forget */ }
}

// ---------- recovery ----------
// The recovery copy of doc: what saving would write now, floating pixels included (without
// dropping them), plus who made it from which file version.
async function recoveryJson(doc) {
  const snap = snapshotDoc(doc, { pixelsOf: pixelsWithFloating });
  const made = { tab: TAB, base: doc.version ?? null, time: Date.now() };
  return { ...(await encodeSnapshot(snap)), tqRecovery: made };
}

// Asks whether to restore the recovery copy at key (json: the copy, when already fetched).
// res: the open response of the file shown behind the question, or null (never saved/untitled).
async function offerRecovery(key, info, res, json = null) {
  const doc = ed.doc;
  const untitled = key === UNTITLED_KEY;
  if (!json) {
    try { json = await api.getRecovery(key); } catch { return; } // gone meanwhile
  }
  if (ed.doc !== doc) return;
  const from = json?.tqRecovery ?? {};
  let older = false;
  if (res) {
    if ('base' in from) older = (from.base ?? null) !== (res.version ?? null); // the file was saved since
    const f = await fileEntry(res.importedFrom ?? res.path);
    older ||= !!f && f.mtime > info.mtime;
  }
  const when = formatTime(info.mtime);
  const otherTab = from.tab && from.tab !== TAB ? ' It was made in another editor tab — if that tab is still open, the work is there too.' : '';
  const name = untitled ? 'an untitled sprite' : baseName(key);
  const choice = await ask({
    title: 'Restore unsaved work?',
    icon: 'info',
    message: h('span', {}, 'Unsaved work on ', h('b', {}, name), ` from ${when} was kept when the editor closed.`),
    detail: (older
      ? `Careful: it is older than ${res?.importedFrom ?? 'the saved file'}. Restoring brings back the older state.`
      : res ? 'Restoring replaces the saved version you see now. Save afterwards to keep it.'
        : untitled ? 'It was never saved.' : `${key} itself was never saved.`) + otherTab,
    buttons: [
      { label: 'Discard it', value: 'discard', kind: 'danger', left: true },
      { label: 'Not now', value: null },
      { label: `Restore from ${when}`, value: 'restore', kind: 'primary', default: true },
    ],
    cls: 'dlg-recovery',
    width: 480,
  });
  if (choice === 'discard') {
    try { await api.deleteRecovery(key); ed.status('Discarded the unsaved copy'); } catch (e) { ed.status(`Could not discard: ${e.message}`, 'error'); }
    return;
  }
  if (choice !== 'restore') {
    // Keep the copy until the user decides: nothing is posted over it meanwhile.
    if (ed.doc !== doc) return;
    docMeta(doc).deferred = { key, mtime: info.mtime };
    ed.status(`Kept the unsaved copy from ${when} — open ${untitled ? 'the editor' : baseName(key)} again to restore it. Until then your new changes get no recovery copy.`, 'warn');
    return;
  }
  try {
    const restored = await docFromJson(json);
    restored.path = untitled ? null : key;
    restored.importedFrom = res?.importedFrom ?? null;
    restored.version = res ? res.version ?? null : null;
    const prev = ed.doc ? meta.get(ed.doc) : null;
    ed.setDoc(restored);
    meta.set(restored, { confirmReplace: prev?.confirmReplace ?? null, isNew: !res && !untitled });
    ed.history.markUnsaved();
    setUrlFile(untitled ? null : res?.importedFrom ?? key);
    ed.status(`Restored unsaved work from ${when} — save to keep it`, 'warn');
  } catch (e) {
    ed.status(`Could not restore: ${e.message}`, 'error');
  }
}

// Posts the doc to /api/recovery when it has changes that were not posted yet (or were posted a
// while ago). With no unsaved changes left (saved, or undone back to the saved state) the
// earlier copy is deleted. Resolves when done (or right away when there is nothing to do).
export function postRecovery() {
  const doc = ed?.doc;
  const hist = ed?.history;
  if (!doc || !hist || recovery.busy || saving || hist.pending || hist.inGroup) return recovery.busy;
  const m = docMeta(doc);
  const key = recoveryKey(doc);
  if (m.discarded || m.deferred?.key === key) return null;
  const mine = recovery.doc === doc && recovery.key === key;
  if (!hist.dirty) {
    if (mine) {
      recovery.doc = null;
      recovery.busy = api.deleteRecovery(key).catch(() => {}).finally(() => { recovery.busy = null; });
    }
    return recovery.busy;
  }
  const id = hist.contentId;
  if (mine && recovery.id === id && Date.now() - recovery.time < RECOVERY_REFRESH) return null;
  recovery.busy = (async () => {
    const json = await recoveryJson(doc);
    await api.putRecovery(key, json);
    if (ed.doc === doc && !docMeta(doc).discarded) Object.assign(recovery, { doc, key, id, time: Date.now() });
  })().catch((e) => {
    console.warn('recovery post failed', e);
  }).finally(() => { recovery.busy = null; });
  return recovery.busy;
}

// An untitled doc at start-up: offer the untitled recovery copy, if there is one.
async function offerUntitledRecovery() {
  const doc = ed.doc;
  if (!doc || doc.path) return;
  let json;
  try { json = await api.getRecovery(UNTITLED_KEY); } catch { return; }
  if (ed.doc !== doc || ed.history.dirty) return;
  offerRecovery(UNTITLED_KEY, { mtime: json?.tqRecovery?.time ?? Date.now() }, null, json);
}

// ---------- import banner ----------
let banner = null;

function showBanner(res) {
  hideBanner();
  const warnings = res.warnings ?? [];
  const notes = h('ul', { class: 'ib-notes', hidden: true }, warnings.map((w) => h('li', {}, w)));
  const toggle = warnings.length
    ? h('button', {
      type: 'button', class: 'link ib-toggle', 'aria-expanded': 'false',
      onclick: () => {
        notes.hidden = !notes.hidden;
        toggle.setAttribute('aria-expanded', String(!notes.hidden));
        toggle.textContent = `${notes.hidden ? 'Show' : 'Hide'} ${plural(warnings.length, 'import note')}`;
      },
    }, `Show ${plural(warnings.length, 'import note')}`)
    : null;
  const text = h('div', { class: 'ib-text' });
  banner = h('div', { class: 'import-banner', role: 'status' },
    h('span', { class: 'ib-icon', html: ICONS.info }),
    h('div', { class: 'ib-main' }, text, toggle, notes),
    h('button', { type: 'button', class: 'icon-btn ghost ib-close', title: 'Dismiss', 'aria-label': 'Dismiss', html: ICONS.close, onclick: hideBanner }));
  banner.doc = ed.doc;
  banner.res = res;
  banner.text = text;
  updateBanner();
  $('#canvas-area').append(banner);
}

function updateBanner() {
  if (!banner) return;
  const { res } = banner;
  const saved = banner.doc === ed.doc && !docMeta(ed.doc).confirmReplace && !ed.history.dirty && lastReport;
  const ase = baseName(res.importedFrom);
  const tq = baseName(res.path);
  const strip = !!ed.project.strips && /\.png$/i.test(ase);
  banner.text.textContent = '';
  if (strip) {
    banner.text.append(h('b', {}, saved ? 'Saved as ' : 'Opened from '), h('code', {}, saved ? tq : ase),
      ...(saved ? [': open that from now on (a link to ', h('code', {}, ase), ' does), and saving writes the game’s picture.']
        : [' — Save writes ', h('code', {}, tq), ', the sprite with its layers, and the game’s picture.']));
  } else if (saved) {
    banner.text.append(h('b', {}, 'Saved as '), h('code', {}, tq), ` — ${ase} was not changed.`);
  } else {
    banner.text.append(h('b', {}, 'Imported from '), h('code', {}, ase), ' — Save writes ', h('code', {}, tq),
      `; the ${ase.slice(ase.lastIndexOf('.'))} is not changed.`);
  }
  banner.title = `${res.importedFrom} → ${res.path}`;
}

function hideBanner() {
  banner?.remove();
  banner = null;
}

// ---------- init ----------
export function init(editor) {
  ed = editor;
  shortcuts.handle('file.save', () => { save(); });
  shortcuts.handle('file.save-as', () => { saveAs(); });

  ed.on('doc', (doc) => {
    lastReport = null;
    setSaveStatus('', 'info');
    if (banner && banner.doc !== doc) hideBanner();
  });
  ed.on('history', () => {
    if (!ed.history) return;
    if (ed.history.dirty) setSaveStatus('Unsaved changes', 'info', lastReport?.details ?? '');
    else if (lastReport) setSaveStatus(lastReport.text, lastReport.kind, lastReport.details);
  });
  ed.on('ready', offerUntitledRecovery);

  setInterval(postRecovery, RECOVERY_INTERVAL);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') postRecovery();
  });
  window.addEventListener('beforeunload', (e) => {
    if (ed.history?.dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}
