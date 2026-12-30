// What an export means for the game's project, shared by the save details popover (topbar.js) and
// the Export dialog: scene problems (an animation a scene plays is gone, a scene uses a file this
// sprite no longer writes), files left as they are because they were edited in Godot (with
// Regenerate), the old files from earlier exports (one collapsible group with "Delete unused old
// files"), the old sprite's files after a rename and where the sprite is used. Of strips: the
// pictures that are not this sprite's to replace, and what became of those it replaced. Only
// rendering: the caller passes the actions and renders again with the new result.

import { baseName, plainPath as noRes } from '../docio.js';
import { project } from '../project.js';
import { ICONS } from '../icons.js';
import { plural } from '../util.js';
import { h } from './dom.js';

// Why delete_stale kept a file: {file, reason, used_by} -> "still used by …" or the reason.
const keptWhy = (k) => (k.used_by?.length ? `still used by ${k.used_by.map(noRes).join(', ')}` : k.reason);

// Runs action(...) with btn showing busy; errors go to onError (or the button's title).
async function busy(btn, action, onError) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.classList.add('busy');
  btn.textContent = `${label.replace(/…$/, '')}…`;
  try {
    return await action();
  } catch (e) {
    onError?.(e.message ?? String(e));
    return null;
  } finally {
    if (btn.isConnected) {
      btn.disabled = false;
      btn.classList.remove('busy');
      btn.textContent = label;
    }
  }
}

// Scene problems: a warning box for the top of the report. null when there are none. room: the
// sprite is a room (layers mode) in a project with rooms, so "Add to room scene…" is a way to fix
// them.
export function problemsBox(problems, { room = false } = {}) {
  if (!problems?.length) return null;
  const kinds = new Set(problems.map((p) => p.kind));
  const fixes = [];
  if (kinds.has('animation')) fixes.push('Give the animation its old name again here, or pick the new name in Godot (select the node → Animation and Autoplay in the Inspector).');
  if (kinds.has('stale')) fixes.push(`In Godot, load the new file into that node (see Game files)${room ? ', or use “Add to room scene…”' : ''}; then the old files can be deleted.`);
  return h('div', { class: 'gr-problems alert warn', role: 'alert' },
    h('div', { class: 'gr-head' }, h('span', { class: 'gr-icon', html: ICONS.warn }),
      h('b', {}, problems.length === 1 ? 'A Godot scene needs a fix' : `${problems.length} things in Godot scenes need a fix`)),
    h('ul', { class: 'gr-list' }, problems.map((p) => h('li', { dataset: { kind: p.kind } }, p.text))),
    h('p', { class: 'gr-fix' }, fixes.join(' ')));
}

// Outputs edited in Godot and left as they are, each with Regenerate. onRegenerate(file) resolves
// when done (the caller renders the new state). null when there are none.
export function editedBox(edited, { onRegenerate, onError } = {}) {
  if (!edited?.length) return null;
  return h('div', { class: 'gr-edited alert warn' },
    h('div', { class: 'gr-head' }, h('span', { class: 'gr-icon', html: ICONS.warn }), h('b', {}, 'Edited in Godot, so not updated')),
    h('ul', { class: 'gr-list' }, edited.map((e) => {
      const btn = h('button', {
        type: 'button', class: 'gr-regen small', dataset: { file: e.file },
        title: `Overwrite ${baseName(e.file)} with this sprite's export. It keeps its UID, so scenes that use it stay connected; the changes made to it in Godot are lost.`,
      }, 'Regenerate');
      btn.addEventListener('click', () => busy(btn, () => onRegenerate?.(e.file), onError));
      const also = e.also?.length ? ` (so was ${e.also.map(baseName).join(' and ')}, to keep them matching)` : '';
      return h('li', {}, h('span', {}, h('code', {}, baseName(e.file)), ` was edited in Godot and was left as it is${also}.`), onRegenerate ? btn : null);
    })));
}

// Pictures a strip export would replace that this sprite did not make: nothing was written. With
// Replace…, which asks. null when there are none.
export function foreignBox(foreign, { onReplace, onError } = {}) {
  if (!foreign?.length) return null;
  const btn = h('button', { type: 'button', class: 'gr-replace small', title: 'Put this sprite’s pictures in their place; a copy of each old one is kept' }, 'Replace…');
  btn.addEventListener('click', () => busy(btn, () => onReplace?.(), onError));
  return h('div', { class: 'gr-foreign alert warn', role: 'alert' },
    h('div', { class: 'gr-head' }, h('span', { class: 'gr-icon', html: ICONS.warn }), h('b', {}, 'The game still shows the old picture')),
    h('ul', { class: 'gr-list' }, foreign.map((f) => h('li', {}, h('span', {}, h('code', {}, noRes(f.file)), ` was ${f.why}.`)))),
    onReplace ? h('p', { class: 'gr-fix' }, btn) : null);
}

// The strips that the new ones took the place of, and where the pictures that were not this
// sprite's own are kept. null when there is nothing to say.
export function replacedBox({ removed, copies } = {}) {
  if (!removed?.length && !copies?.length) return null;
  return h('div', { class: 'gr-replaced' },
    removed?.length ? h('p', { class: 'gr-done' }, h('span', { class: 'gr-icon ok', html: ICONS.check }),
      `Removed ${removed.map(baseName).join(', ')}: the new files take ${removed.length > 1 ? 'their' : 'its'} place.`) : null,
    copies?.length ? h('p', { class: 'muted' }, `The old ${copies.length > 1 ? 'pictures are' : 'picture is'} kept in `,
      ...copies.flatMap((c, i) => [i ? ', ' : '', h('code', {}, c)]), '.') : null);
}

// The old files of earlier exports as one collapsible group with "Delete unused old files".
// result: the last {deleted, kept} answer, shown inside. onDelete(files) resolves when done.
export function staleBox(stale, { onDelete, onError, result = null } = {}) {
  const deleted = result?.deleted ?? [];
  const kept = result?.kept ?? [];
  if (!stale?.length && !deleted.length) return null;
  const why = new Map(kept.map((k) => [k.file, k]));
  const items = (stale ?? []).map((f) => {
    const k = why.get(f);
    const note = k ? keptWhy(k) : null;
    return h('li', {}, h('span', { class: 'gr-path' }, noRes(f)), note ? h('span', { class: 'gr-why' }, ` — ${note}`) : null);
  });
  const btn = h('button', {
    type: 'button', class: 'gr-delete small',
    title: `Deletes those of these files that nothing in the game project uses${project.godot_files ? ' (and Godot’s .import files next to them)' : ''}. Files that are still used stay, with who uses them.`,
  }, 'Delete unused old files');
  btn.addEventListener('click', () => busy(btn, () => onDelete?.(stale), onError));
  const summary = stale?.length
    ? `${plural(stale.length, 'old file')} from earlier exports`
    : `Deleted ${plural(deleted.length, 'old file')}`;
  const box = h('details', { class: 'gr-stale', open: !!result },
    h('summary', {}, summary),
    h('div', { class: 'gr-stale-body' },
      deleted.length ? h('p', { class: 'gr-done' }, h('span', { class: 'gr-icon ok', html: ICONS.check }),
        `Deleted ${deleted.map(baseName).join(', ')}.`) : null,
      stale?.length ? h('p', { class: 'muted' }, 'This sprite exported them before (under another name, layer or folder) and no longer writes them.') : null,
      items.length ? h('ul', { class: 'gr-files' }, items) : null,
      stale?.length && onDelete ? btn : null));
  return box;
}

// After a rename (Save as… that deleted the old .tqsprite), the old sprite's game files that the
// new export does not write: those deleted, and those kept with the reason. renamed: the save
// answer's {from, deleted, kept, note}. null when there is nothing to say.
export function renamedBox(renamed) {
  const deleted = renamed?.deleted ?? [];
  const kept = renamed?.kept ?? [];
  if (!deleted.length && !kept.length && !renamed?.note) return null;
  return h('div', { class: 'gr-renamed' },
    h('div', { class: 'sp-head caps' }, `Old game files of ${baseName(renamed.from)}`),
    renamed.note ? h('p', { class: 'muted' }, renamed.note) : null,
    deleted.length ? h('p', { class: 'gr-done' }, h('span', { class: 'gr-icon ok', html: ICONS.check }),
      `Deleted ${deleted.map(baseName).join(', ')}.`) : null,
    kept.length ? h('ul', { class: 'gr-files' }, kept.map((k) => h('li', {}, h('span', { class: 'gr-path' }, noRes(k.file)),
      h('span', { class: 'gr-why' }, ` — kept, ${keptWhy(k)}`)))) : null);
}

// "Used in Godot" rows from GET /api/usage.
export function usageList(usage) {
  if (!usage?.length) return h('p', { class: 'muted gr-unused' }, 'Not used in any scene yet.');
  const rows = usage.map((u) => {
    const where = noRes(u.scene) + (u.node && u.node !== '.' ? ` › ${u.node}` : '');
    let what;
    if (u.how === 'instance') what = `instance of ${baseName(u.file)}`;
    else if (u.how === 'resource') what = `uses ${baseName(u.file)}`;
    else {
      const anim = [u.animation && `plays “${u.animation}”`, u.autoplay && u.autoplay !== u.animation && `autoplays “${u.autoplay}”`].filter(Boolean);
      what = `${baseName(u.file)}${anim.length ? ` · ${anim.join(', ')}` : ''}`;
    }
    return h('li', { title: `${u.scene}${u.node ? ` › ${u.node}` : ''} → ${u.file}` },
      h('span', { class: 'gr-where' }, where), h('span', { class: 'gr-what muted' }, what));
  });
  return h('ul', { class: 'gr-usage' }, rows);
}
