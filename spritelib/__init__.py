"""Tumeric Sprite's Python side, shared by server.py and sprite_tool.py. Standard library only.

tqsprite  the .tqsprite model (load, validate, normalize, save, composite), the project path rules, FileCache
project   the project: finding its root, its settings (tumeric-sprite.json), the bundled palette
gpl       GIMP palettes
png       PNG encoding and decoding
images    PNG files opened as sprites, and previews (/api/thumb)
aseprite  Aseprite import and export
godot     the game export: PNG sheets, SpriteFrames .tres and scenes
scenes    reading the Godot project's scenes: where a sprite is used, stale outputs, rooms
overlay   the room overlay: a room scene's walkable area, exits, NPCs and player in a sprite's canvas pixels
moods     a project's mood files: list, read, write keeping other keys, delete
"""
