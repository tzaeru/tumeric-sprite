# CLAUDE.md

Tumeric Sprite: a palette-locked pixel editor with layers, an exposure-sheet timeline and a Godot export. A Python 3.8+ standard-library server (`server.py`), a command line (`sprite_tool.py`) and a vanilla JS page (`web/`), no build step and nothing to install. The empty `.gdignore` lets a Godot project hold this repository as a subfolder.

## Rules

- **Generic by default.** Nothing in the code, tests, docs or screenshots names one project, its scenes, scripts or files. What a project needs to say about itself goes in its `tumeric-sprite.json` (`spritelib/project.py` has every key and default); a feature that only some projects have use for (`rooms`, `moods`, `strips`) is off until its settings turn it on, and the page then shows no trace of it.
- **A project that sets its settings gets the same behaviour as before**, and no setting changes what an export writes: that depends only on the sprite and the files on disk. The marker `tumeric-sprite-editor`, the format name `tqsprite` and the `.tqsprite` extension are in every project's files; never change them.
- **The art is the user's.** Never draw into a user's sprites or change them unless asked; machine-made pixels go on proposal layers. Tests and screenshots use synthetic sprites (bands, checkerboards, simple shapes), never a project's real art, and run in throwaway projects, never in a real one: always give a server `--project`.
- `README.md` is the user's own text, short on purpose: keep additions to a line or two. The user documentation is `web/documentation/`, served at `/documentation/`.
- Subagents never commit or run git commands that write.

## Run

    python3 server.py                  # in a project folder; http://127.0.0.1:8766 (--port N for another)
    python3 server.py --project DIR    # another project; --open also opens a browser tab

The project is `--project`, else `$TUMERIC_SPRITE_PROJECT`, else the nearest folder at or above the current one that holds `tumeric-sprite.json` or `project.godot`, else the nearest such folder above the editor's own (so a copy inside a project finds it from anywhere), else the current folder. The editor's own folder is never a project, a project folder that does not exist is an error, and a `tumeric-sprite.json` that cannot be read stops the editor; a single bad value in it is a warning, shown when the page starts. The server listens on 127.0.0.1, and its API answers only the editor's own page, so other sites and host names are refused. Unsaved work is kept outside the project and the editor, in `$XDG_STATE_HOME/tumeric-sprite/recovery` (`$TUMERIC_SPRITE_RECOVERY` moves it anywhere, the setting `recovery_dir` into the project). Without a palette file in the project the bundled `spritelib/tumeric-256.gpl` is used (256 colors, 50 ramps of five).

## Getting sprites into Godot

```mermaid
flowchart LR
  save["Ctrl+S"] --> src["sprites/name.tqsprite<br/>(source)"]
  save --> exp["sprites/export/<br/>.png sheet · .tres SpriteFrames<br/>· optional .tscn<br/>(a room's layers in name/)"]
  exp --> godot["Godot imports the sheet<br/>(.png.import holds its UID)"]
  godot -.->|next save copies the UID| exp
  exp --> room["room scene<br/>(by hand, or Add to room scene…)"]
```

Save writes the `.tqsprite`. While *Export on every save* is on (the default), it also writes the game files into the sprite's export folder: the project's `export_dir` (`sprites/export/` by default) unless *Game export…* names another. *Game export…* sets what they are:

| Export mode | Files, in the export folder |
|---|---|
| Whole sprite (characters, props) | `<name>.png`, a sheet of the unique frames; `<name>.tres`, a SpriteFrames with one animation per timeline animation (or `default`); optionally `<name>.tscn`, an AnimatedSprite2D with its origin at the feet |
| Each layer separately (rooms) | `<name>/<name>-<layer>.png` and `.tres` per layer, in a folder named after the sprite; optionally, next to that folder, `<name>.tscn` with the layers behind the player and `<name>-front.tscn` with those ticked *In front of characters* |

    sprites/export/yard.tscn             what a room scene instances
    sprites/export/yard-front.tscn       only with layers in front of characters
    sprites/export/yard/yard-grass.png   every layer's sheet (with Godot's .png.import)
    sprites/export/yard/yard-grass.tres  and SpriteFrames

- **Ownership.** Every generated file carries a marker and a hash of its own content. The export writes nothing if a target file lacks the marker or belongs to another sprite that still exists. It leaves a file edited in Godot alone until you press *Regenerate*. Change the sprite and save; don't edit generated files.
- **Stable output.** The files depend only on the sprite and the UIDs already on disk. Saving an unchanged sprite rewrites nothing, and the `.tres` and `.tscn` UIDs stay the same. A sheet's UID comes from Godot's `.png.import`, so save once more after Godot first imports a new sheet.
- **Layer files exported loose** (by versions before a room's layer files had a folder) are moved into `<name>/` by the next save, each sheet with its `.png.import`, keeping their UIDs; the save reports the move once as a warning. The rules of ownership hold for a move too.
- **Renaming.** *Save as…* (`Ctrl+Shift+S`) with *Delete `<name>.tqsprite` (rename)* ticked deletes the old source once the new one is saved. With *Rename the game files to match* ticked, the game files get the new name (a room's layer files a folder of that name) and the old ones nothing uses are deleted, with the old room's folder once it is empty; unticked, they keep their names and UIDs, so scenes keep working. A copy (the rename box unticked) gets its own game files.
- **Commit** the `.tqsprite` and, in the export folder and the rooms' folders in it, the `.png`, `.png.import`, `.tres` and `.tscn` files.

*Open* also lists `.aseprite` files and PNG images. Each opens as a copy, and Save writes a `.tqsprite` next to it.

## Strips, for a game without Godot

With the setting `strips` on, the game reads its sprites as PNG strips and the editor works on those (`spritelib/strips.py`); `"godot": false` also hides every word about Godot. A third export mode, `strip`, writes them to the sprite's export folder, straight where the game reads them:

    bat@4.png         four frames side by side (one frame: bat.png)
    bat@4.glow.png    the same size: the Glow layers, what shines by itself; only when something is drawn on them
    bat-red@4.png     a color variant (an @ is followed by the number of frames)

- **Opening** a strip (`/api/open`, a link `/?file=art/bat@4.png`) gives its `.tqsprite` when it has one, else a sprite with its exact pixels. Off-palette ones are reported (`unlike`) and the page asks; so it does when the strip is not what its sprite makes (`strip.differs`). A strip of another frame count is found by its name.
- **Ownership** as above, with one difference: a target that is not this sprite's own, or was changed since, can be taken over once the user agrees. The export then writes nothing and lists `foreign`; `replace=1` (`export --replace`) writes and first copies each picture that goes into `replaced` in the recovery folder. A PNG that already shows the same pixels is left as it is, unasked. Files of another sprite that still exists are an error.
- **One strip of a name**: other frame counts of it, and a glow with nothing in it any more, are deleted once the new files are there.

## Transparency and special values

- **Any pixel has its own alpha**; its color is still a palette color. Painting replaces a pixel, color and alpha both; colors mix only where layers overlap: `over`/`blendRect` in `doc.js` and `over` in `tqsprite.py`, which must agree to the last bit. What writes a mix back into a drawing (Merge down, merging a proposal) snaps it to the palette. A sprite of solid and empty pixels takes the same paths and gives the same bytes as before there were others.
- **The transparency view** (`editor.transparency`, `view.js alphas()`) is a view and nothing else: red corners of strength 0.5 + 0.5 × (1 − alpha), none on a solid pixel.
- **Special values** are what a pixel tells the game: a key, with a text or a number if it needs one. They are the `specials` of a drawing (never of its proposal), so linked frames share them, and a floating selection carries those of its pixels. `spritelib/specials.py` is the file's and the game's side, `web/js/specials.js` the model in the page, `ui/specials.js` and `tools/specials.js` what the user sees.
- **In the game files**: an exported PNG has them in its text `Specials`, JSON `[{"x", "y", "key", "value"?}]` in pixels of that picture (a sheet's cells, a strip's frames), and `Hash` covers that text. A SpriteFrames has `metadata/specials`, `{animation: {frame: [{"key", "value"?, "x", "y"}]}}`, in pixels of the frame. The upper layer's wins where two have one key on a pixel. Those of Guide layers stay out, those of Glow layers are in the strip itself, never in the `.glow.png`. Opening a PNG reads them back. Without any, neither file has a trace of them.
- **The kinds a project uses** are its setting `specials`; they only decide what the editor offers and what `check` says of a value. The page edits that one key of `tumeric-sprite.json` (`project.put_special`, `delete_special`) and leaves every other byte alone.

## Command line

    python3 sprite_tool.py info sprites/lamp.tqsprite       # canvas, frames, layers and their drawings (proposals, half-transparent pixels, special values), animations, outputs
    python3 sprite_tool.py export sprites/*.tqsprite        # write the game files, as Save does; --replace: strips over PNGs it did not make
    python3 sprite_tool.py check sprites/*.tqsprite         # format, off-palette pixels, special values the project does not define, unwritable export; exit 1 on problems
    python3 sprite_tool.py import sprites/lamp.aseprite     # .tqsprite next to it; --force replaces one
    python3 sprite_tool.py to-aseprite sprites/lamp.tqsprite -o /tmp/lamp.aseprite   # never over an existing file
    python3 sprite_tool.py specials sprites/export/*.png    # the special values in PNGs as JSON, for a game that cannot read a PNG's texts

`info` also reads `.aseprite` files and PNGs. `--palette` overrides the project palette for `import`, `to-aseprite`, `check` and `info`. Paths are relative to the current folder. The project is `--project DIR`, else `$TUMERIC_SPRITE_PROJECT`, else the nearest folder above each file that holds `tumeric-sprite.json` or `project.godot`, else the current folder when the file is in it. `export` lists files edited in Godot and old outputs but does not look for scene problems.

## The `.tqsprite` format

JSON written only by the Python side (server and command line) in one canonical form: 2-space indent, fixed key order, one frame, drawing or animation per line. It diffs well, and saving the same sprite twice gives the same bytes.

    format, version   "tqsprite", 1
    width, height     canvas size in pixels
    palette           "tumeric-256.gpl"                    the project's palette file, as the settings name it
    frames[]          { duration }                        milliseconds
    layers[]          { name, visible, locked, export, front, reference, light?, glow?, opacity, proposal?, cels, drawings }   bottom layer first
      proposal        { visible, game }                   only for a layer with a proposal layer
      cels[]          one per frame: index into drawings, or null for nothing
      drawings[]      { x, y, w, h, rgba, specials?, proposal? }   cropped image; rgba = base64 of zlib-compressed RGBA
        specials[]    [x, y, key] or [x, y, key, value]   special values, in canvas pixels, sorted by y, x, key; only when there are some
        proposal      { x, y, w, h, rgba }                the drawing's proposal pixels, cropped the same way; only when there are some
    tags[]            { name, from, to, direction, loop, color? }   animations; frames counted from 0
    variants[]?       { name, map }                       color variants; map: {"57": 167}, palette index to palette index
    export            { mode, name, dir, scene, auto }

How the keys map to the editor's names:

- `reference` is a Guide layer, and `opacity` is how faded it shows. A layer with `export: false` also shows as Guide.
- `front` is *In front of characters*.
- `light: true` marks the one Light layer (always a Guide layer, written only on it): where a room keeps its colors in a mood. Save writes its first frame, white with its alpha, as `<name>/light.png` beside a room's layer files; *Add to room scene* sets it as the room root's `rooms.light_property` when the root has none. The page offers the Light layer only in a project with `moods`.
- `glow: true` marks a Glow layer (a Guide layer too, any number of them): the mode `strip` writes their pixels as `<name>.glow.png`. Only what is drawn on the other layers can shine. The page offers it only in a project with `strips`.
- `proposal` on a layer is its proposal layer: machine-made pixels kept apart from the hand-drawn ones, on a row of their own under the layer. `visible` is its eye and `game` is its *In game* switch: the export flattens the proposals over their drawings only when it is on (and the layer is exported). The pixels are the `proposal` of each drawing, so they follow it through linked frames. A sprite without proposal layers has no `proposal` keys at all, so its text is what it always was.
- `tags` are animations. `direction` is `forward`, `reverse` or `pingpong`.
- `variants` are color variants (*Sprite › Color variants…*): the same drawing with the palette colors of `map` swapped; a color it leaves out stays. The export writes each one's own files, `<name>@<variant>.png`, `.tres` and `.tscn` (a room: `<name>@<variant>/` and its scenes), beside the sprite's; the scene's root node is `<name>_<variant>`, as Godot allows no `@` in node names. Written only when there are some.
- `mode` is `sprite` (Whole sprite), `layers` (Each layer separately) or `strip` (A strip). An empty `name` means the file name, and `scene` and `auto` are the two checkboxes. The editor writes the project's `export_dir` into every new sprite as its `dir`; a file without one gets `sprites/export`.

Frames whose cels hold the same index are linked. Saving crops drawings and proposals to their pixels, drops unused drawings and empty proposals and numbers the rest by first use. Outside Guide layers (in a strip in its Glow layers too), pixels should be palette colors, at any alpha; `check` reports any that are not, in proposals only when they are in the game. Unknown keys are dropped with a warning, and a newer `version` is refused. Proposal pixels on a layer without a proposal layer give it one (not in the game), with a warning. Aseprite copies get each proposal layer as a layer of its own, `<layer> (proposal)`, right above its layer; special values are not in them.

## Code

    server.py           HTTP server and JSON API; Project does every file operation, resolve() checks every path
    sprite_tool.py      the command line
    spritelib/          shared by both, and imported by other tools, so it stays self-contained in its folder:
                        project (the project's root and its settings, tumeric-sprite.json; every default lives here),
                        tqsprite (model, validation, canonical JSON, path rules, file cache), godot (export),
                        strips (PNG strips and their glow: read as a sprite, export),
                        scenes (Used in Godot, old files, Add to room scene), overlay (a room scene's walkable area,
                        exits, entrances, NPCs and the player, in canvas pixels, for the room overlay), moods (a
                        project's mood files: list, read, write keeping other keys, delete), specials (special
                        values: rules, a PNG's text), aseprite, png,
                        gpl, images (PNG as sprite), tumeric-256.gpl (the bundled default palette)
    web/js/             ES modules, no build step
      project (the server's /api/project answer: settings and which optional features are on),
      doc, frames, history, codec, palette, pixels, selection, edit-ops, sprite-ops, reference, variants,
      rotate (turning pixels by any angle: 'smooth', the default, and 'shear', which keeps every pixel),
      moods (a mood's map by #rrggbb, the 4x4 light and dither-in rule), glow (the preview's light),
      proposal (proposal layers; writeProposal is the hook for generated pixels),
      specials (special values of pixels),
      propose-fill (Propose fill's mask, sources and engine request): model and edit logic
      propose/          fill engines for Propose fill: the registry and contract (engine.js), runEngine
                        in a worker (run.js), the built-in patch synthesis (patch-engine.js)
      editor (state, events), main (bootstrap, MODULES), shortcuts (every key), view (canvas), docio, api
      tools/            registry and pointer dispatch in index.js, one module per tool family
      ui/               top bar, toolbar, timeline*, panels, dialog-*, file-flow (save, open, recovery), godot-report,
                        reference (Compare with…), room-overlay, variants (Color variants…), moods (Moods…),
                        color-map (the color-map editor both share), specials (special values: a pixel's, the
                        list, the project's), opacity-slider
    web/documentation/  the user docs; docs.js builds the key table from shortcuts.js
    tests/              backend unit tests, browser harness, e2e/ scenarios, make_doc_screenshots.py

All three suites pass and should stay that way:

    python3 -m unittest discover -s tests -t .                  # backend; loads an export in Godot when $GODOT names a binary (or `godot` sits beside this folder)
    python3 tests/run_browser_tests.py                          # in-page unit tests (web/tests.html)
    python3 tests/run_browser_tests.py --e2e --strict-console   # end-to-end, a few minutes; -k REGEX filters

The browser tests need `firefox` on PATH (or `$TUMERIC_SPRITE_FIREFOX`). `tests/browser.py` drives headless Firefox over Marionette. `tests/fixtures.py` builds a throwaway project (the bundled palette, generated `.aseprite` files and a settings file with rooms and moods on) and starts `server.py` on a free port with `$TUMERIC_SPRITE_PROJECT` pointing at it. Use them for ad-hoc checks too, never a real project. Everything the suites need is in this repository. With `TUMERIC_SPRITE_TEST_PROJECT=<folder>` the backend suite also checks a real project: every `.tqsprite` resaves to the same bytes, its `.aseprite` files import, and add-to-room loads in Godot.

An e2e scenario is a `test_*(browser, server)` function in `tests/e2e/`. The app state is `window.__editor`. Run page modules through `window.eval`, as `run_action` in `tests/e2e/test_app_ux.py` does; an `import()` straight in `js()` gets separate module instances.

Conventions:

- Python 3.8+ standard library only. Vanilla JS with no dependencies or CDN.
- Format logic lives in `spritelib`. Only Python writes `.tqsprite`: the page sends JSON, and the server validates and normalizes it.
- Where the game files go is decided in one place, `godot.units` (a unit is a path inside the export folder: `<name>`, or `<name>/<name>-<layer>` for a room's layer); `exportPlan` in `web/js/docio.js` mirrors it for the dialogs (and `strips.file_names` for strips). Everything is relative to the sprite's own `export.dir`: nothing may assume `sprites/export`, which is only the default for new sprites.
- Generated files carry the marker (PNG text `Software`, `metadata/generator`) and the content hash (PNG text `Hash`, `metadata/generator_hash`). The ownership guard, the edited-file check and Regenerate rely on both. The export may depend only on the sprite and the UIDs on disk, and its text must match what Godot 4.8 writes (`test_godot.py` checks; the files need Godot 4.6 or newer), so re-exports are byte-identical.
- Every document change goes through `history`; a stroke is one undo step. Every key lives in `shortcuts.js`.
- UI text says drawing, frame, linked, animation and Guide layer, never cel or tag.
- A UI change updates `web/documentation/` too. `python3 tests/make_doc_screenshots.py` regenerates the screenshots, the README's two included, in a throwaway project with sprites it draws itself.

Where things go:

| Adding | Touches |
|---|---|
| A tool | A module in `web/js/tools/` that calls `registerTool` (see `brush.js`), imported in `main.js`, plus a `tool.<id>` entry in `shortcuts.js` |
| An action | A `shortcuts.js` entry and `shortcuts.handle(id, fn)` in the module that owns it; buttons and menus bind by id |
| A UI module | Export `init(editor)` and add it to `MODULES` in `main.js` |
| A project setting | `spritelib/project.py` (default, validation, the docstring), `/api/project` if the page needs it, the *Project settings* section of the docs, a test in `test_project.py` |
| A format field | `tqsprite.py` (the key lists, `from_json`, `to_json`, `dumps`) and `codec.js`; a layer field also `LAYER_PROPS` in `history.js` and `duplicateLayer` in `frames.js`; a drawing field also `copyDrawing` in `doc.js` and the drawing links `snapshot` keeps in `history.js` |
| An endpoint | A `Project` method and a `ROUTES` entry in `server.py`, a wrapper in `api.js`, a test in `test_server.py` |
| A browser unit test file | An import in `web/tests.html` |
| A fill engine | See *Adding a fill engine* below |

### Adding a fill engine

*Propose fill…* (`ui/dialog-propose.js`) knows engines only through `web/js/propose/engine.js`, whose header is the contract: a request (mask, the target layer as context, the frame as the view shows it, the chosen sources, the palette, params and a prompt) and a result (a rect of pixels, 0 outside the mask). The dialog builds its controls from the engine's `params` (`int`, `bool`, `seed`), shows an engine picker once there are two, and a text field for engines with `usesPrompt`.

- Register it with `registerEngine({...})` in a module imported by `propose/engines.js`.
- `worker: true` for pure computation (it runs in `propose/worker.js`, which imports `engines.js`); `worker: false` for one that calls a server, which runs on the main thread with an `AbortSignal`.
- `usesPrompt: true` for one that takes text guidance (`request.prompt`).
- Reject with an `Error` whose message the dialog can show; a cancelled run is an `AbortError`.
- Its `about` is shown in the dialog; a line on what it is good and bad at can go in `HINTS` in `ui/dialog-propose.js`.
- Every proposal stays on the proposal row until the user merges it, so an engine never writes into hand-drawn pixels.
