// Fetch wrappers for the server API (see server.py). Every call resolves to parsed JSON or
// throws ApiError with the server's {"error"} message and the HTTP status. A save with a stale
// `base` version fails with status 409; its body carries the version now on disk.

class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

const q = (params) => new URLSearchParams(Object.entries(params).filter(([, v]) => v != null)).toString();

async function request(method, url, body) {
  // The server refuses writes that are not JSON (a cross-site page cannot send those unasked).
  const opts = { method, headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' } };
  if (body !== undefined) opts.body = JSON.stringify(body);
  let res;
  try {
    res = await fetch(url, opts);
  } catch (e) {
    throw new ApiError('Cannot reach the sprite editor server', 0, null);
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty or non-JSON body */ }
  if (!res.ok) throw new ApiError(data?.error || `HTTP ${res.status}`, res.status, data);
  return data;
}

// The project's settings (see project.js).
export const project = () => request('GET', '/api/project');
export const listFiles = () => request('GET', '/api/files');
// {path, name, colors: [{r, g, b, name}], ramps: {size, count} | null}; no path: the project palette.
export const getPalette = (path = null) => request('GET', path ? `/api/palette?${q({ path })}` : '/api/palette');
// In a project with strips a strip opens its sprite; picture: the strip itself, snap: with its pixels
// made palette colors.
export const openFile = (path, { picture = false, snap = false } = {}) => request('GET', `/api/open?${q({ path, picture: picture ? 1 : null, snap: snap ? 1 : null })}`);
// base: the version openFile/saveSprite returned; the save fails (409) if the file changed since.
// renameFrom (Save as… that renames): a .tqsprite to delete; base is then its version. The answer
// has renamed: {from, deleted: [res], kept: [{file, reason, used_by}], note?}: the old game files.
export const saveSprite = (path, json, base = null, renameFrom = null) => request('PUT', `/api/sprite?${q({ path, base, rename_from: renameFrom })}`, json);
// regenerate: a res path of an output edited in Godot to overwrite anyway (it keeps its UID).
// replace: strips may take the place of pictures this sprite did not make.
export const exportSprite = (path, regenerate = null, replace = false) => request('POST', `/api/export?${q({ path, regenerate, replace: replace ? 1 : null })}`);
// Where the saved sprite's game files are used in Godot: {usage: [{scene, node, file, animation,
// autoplay, how}], problems: [{kind, text, ...}], files, stale, animations}.
export const spriteUsage = (path) => request('GET', `/api/usage?${q({ path })}`);
// Deletes the sprite's stale outputs nothing uses (files: res paths, default all):
// {deleted: [res], kept: [{file, reason, used_by}]}.
export const deleteStale = (path, files = null) => request('POST', `/api/delete-stale?${q({ path })}`, files ? { files } : {});
// The room routes exist only in a project with rooms, the mood routes only in one with moods
// (project.js): elsewhere they answer 404, and nothing calls them.
// Room scenes (they inherit the project's base scene): {rooms: [{path, res, name, title, has:
// {res: bool}}], files: [the sprite's .tscn outputs], light, base}.
export const roomScenes = (path = null) => request('GET', `/api/room-scenes?${q({ path })}`);
// Adds the room sprite's scenes to a room scene: {ok, scene, added: [{file, node, index}],
// already: [res], order: [child names]}; 409 when the room already has them.
export const addToScene = (path, scene) => request('POST', `/api/add-to-scene?${q({ path, scene })}`);
// The room overlay of the saved sprite: {rooms: [{path, name}], scene,
// origin, walkable, exits, entrances, npcs, pickups, obstacles, spawn, player, skipped, error},
// in canvas pixels; scene picks one of the rooms.
export const roomOverlay = (path, scene = null) => request('GET', `/api/room-overlay?${q({ path, scene })}`);
export const getRecovery = (path) => request('GET', `/api/recovery?${q({ path })}`);
export const putRecovery = (path, json) => request('POST', `/api/recovery?${q({ path })}`, json);
export const deleteRecovery = (path) => request('DELETE', `/api/recovery?${q({ path })}`);
// Never replaces a file: 409 with `suggested` (a free name) when path exists.
export const saveAseprite = (path, json) => request('POST', `/api/save-aseprite?${q({ path })}`, json);
// {path}: never an existing file. exact (Save as…): {path, exists}, the path the name gives.
export const newPath = (name, dir, exact = false) => request('GET', `/api/new-path?${q({ name, dir, exact: exact ? 1 : null })}`);
// {found, rooms: [{id, title, status, act, godotScene, name, sprites}], error?} from the project's
// storyboard (rooms.storyboard).
export const storyboardRooms = () => request('GET', '/api/storyboard-rooms');
// Writes a kind of special value ({key, name, value, color, note}) into the project's settings file, in
// the place of the one called `key`, or takes one out. Both: {specials: every kind the project has now}.
export const putSpecial = (kind, key = null) => request('PUT', `/api/special?${q({ key })}`, kind);
export const deleteSpecial = (key) => request('DELETE', `/api/special?${q({ key })}`);
// The project's moods (<moods.dir>/<name>.json). {dir, moods: [{name, version, count}], skipped: [files]}.
export const listMoods = () => request('GET', '/api/moods');
// {name, map: {'#rrggbb': '#rrggbb'}, version, keys: [other keys, kept on save], unreadable: [keys]}.
export const getMood = (name) => request('GET', `/api/mood?${q({ name })}`);
// base: the version opened (null: a new mood, whose file must not exist). renameFrom: the mood's
// old name, whose file goes. Resolves to {name, version, map}; 409 when the file changed meanwhile.
export const putMood = (name, map, base = null, renameFrom = null) => request('PUT', `/api/mood?${q({ name, base, rename_from: renameFrom })}`, { map });
// Deletes that one file, if it is still version base.
export const deleteMood = (name, base) => request('DELETE', `/api/mood?${q({ name, base })}`, {});
// URL of a file's preview PNG (frame 0, longest side <= 96 px); v (the file's mtime) only makes a
// changed file a different URL.
export const thumbUrl = (path, v) => `/api/thumb?${q({ path, v })}`;
