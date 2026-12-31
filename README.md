# Tumeric Sprite

This is a vibecoded pixel editor. I've been using this for one of my game projects.

The only thing special about this editor is that it offers the features and the UX that fits my workflows. It may not be useful for you.

[Features](#features) · [Platforms](#platforms) · [Default palette](#default-palette) · [Building](#building) · [Running](#running) · [Contributions](#contributions) · [License](#license)

![The editor: canvas, tools, palette, and the timeline with its layers and frames](web/documentation/img/readme-editor.png)

![A mood, a color variant, the room overlay, a proposal layer and a menu, all at once](web/documentation/img/readme-everything.png)

## Features

- Paints with one palette only: yours, or the built-in one
- Pencil, eraser, shapes, fill, dithered gradient, shade, selections, lasso, wand
- Rotate a selection by any angle, two ways: smooth, or keeping every pixel
- Layers
- Half-transparent pixels, and a view that points them out
- Animation as an exposure sheet: drawings held and linked across frames
- Undo for everything, and recovery of unsaved work
- Save also writes what Godot loads: sheet, SpriteFrames, scene
- Backgrounds export a file per layer, the front layers apart
- Opens Aseprite files and PNGs, saves Aseprite copies
- Color variants: one drawing, several palette swaps
- Compare with: another sprite beside the one you draw
- Proposal layers: machine-made pixels kept apart from yours
- Propose fill: fills a marked area from the rest of the drawing
- Moods and a room overlay, if your Godot project is set up for them
- Without Godot: PNG strips and their glow, straight into the game's folder
- Special values: notes on single pixels that the game reads from the PNG
- Sprites are text files that diff
- Export, checks and conversion from the command line (`sprite_tool.py -h`)

## Platforms

Made and tested on Linux, in Firefox, for Godot 4.8. It is Python and a web page, so other systems and browsers may work. The exported files need Godot 4.6 or newer. The manual is at `/documentation/` once it runs.

## Default palette

- `tumeric-256.gpl`: 50 ramps of five, six plain colors

![The palette panel](web/documentation/img/palette.png)

## Building

Nothing to build. You need Python 3.8 or newer and Firefox.

## Running

```sh
python3 server.py --project path/to/your/project --open
```

A Godot project is the usual case; any folder works. A `tumeric-sprite.json` in it names its palette, folders and sizes, and turns on rooms and moods. The manual has the keys.

## Contributions

You can open PRs if you want to. I might or might not look at them. If you use AI, include the initial prompts.

## License

CIDERWARE - do whatever you want.
See [LICENSE](LICENSE).
