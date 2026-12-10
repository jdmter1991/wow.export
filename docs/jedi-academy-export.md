# Jedi Academy export

This fork can write World of Warcraft models, their particle effects and map tiles in the formats of
*Star Wars Jedi Knight: Jedi Academy* (and engines based on it, such as OpenJK and NicJK).

Everything is written into a folder laid out like a `.pk3`. Zip its content (or copy it into the game's
`base` folder) to use it. Each export also writes a `*_report.json` that lists the files, the numbers
and **everything that could not be converted** — nothing is left out silently.

## Models: *Export Jedi Academy* (Models tab)

The kind of asset is chosen from the model's path (`jaExportKind` in the config forces one):

| Kind | Chosen for | Written |
|---|---|---|
| `weapon` | `item/objectcomponents/weapon`, `.../shield` | `models/weapons2/wow_<name>/saber_w.glm` (one-bone Ghoul2 mesh with a `*blade1` tag), `ext_data/sabers/wow_<name>.sab`, shader, textures, effect |
| `skeletal` | `creature/`, `character/` | `models/players/wow_<name>/model.glm`, `model.gla` (the model's own skeleton and animations), `animation.cfg`, `model_default.skin`, `ext_data/npcs/wow_<name>.npc`, shader, textures |
| `static` | everything else | `models/map_objects/wow/<name>.md3` (one frame), shader, textures |

Details:

- **Space and size.** WoW model space (x forward, y left, z up) is the game's. `jaExportScale`
  (default 30) is the number of game units per WoW yard, which makes a human about 60 units tall.
  A weapon is turned so that its length (WoW +x) runs along the hilt's +z, as the game's sabers do.
- **Winding.** The game draws the clockwise side of a triangle. The exporter compares the triangles
  with the vertex normals and turns them when needed (recorded as `winding` in the report).
- **Surfaces** are cut to the engine's limits: 1000 vertices per surface, and 32 bones per Ghoul2 surface.
- **Materials.** One shader per combination of texture layers. The M2 blend mode becomes the
  `blendFunc` (alpha key, alpha, additive, modulate...), two-sided materials get `cull disable`,
  and a texture transform that scrolls at a constant speed becomes `tcMod scroll`.
  Layers that use the second UV set fall back to the first.
- **Skeleton.** The GLA has an added `model_root` bone followed by the model's bones (names from the
  bone table, else `bone_<index>`). The game's skeleton format stores a rotation and a translation
  per bone: **bone scale is not stored**, and billboard bones keep their animated direction.
  Stock Jedi Academy takes 72 bones; more needs an engine with a higher limit (NicJK: 256).
- **Animations** are sampled at 20 frames per second. Only WoW animations with a counterpart in the
  game are exported (stand, walk, run, death, wound, attack, jump, swim); each is listed under every
  game animation name that should play it. The report lists the animation ids that were not exported.
- **Attachment points** become bolts (`*att_<id>`) on their bone.
- **Weapons** get a `.sab` file with the blade hidden (`noBlade`), so the model is the weapon; the blade
  runs from a fifth of the model's length to its tip. Moving parts of a weapon keep their rest pose,
  because a hilt is a rigid one-bone model.

## Effects

Particle emitters are converted to one effect file, `effects/wow/<name>.efx`, with a sprite shader
per emitter in the model's `.shader` file.

The two systems are not the same, so this is a best fit, and the report says what was approximated:

| WoW emitter | Game effect |
|---|---|
| Emission rate (continuous) | `count` per play × how often the effect is played. A saber plays its `bladeEffect` once per frame; elsewhere the effect has to be replayed every 50 ms (`repeatDelay`, `fx_runner`) |
| Lifespan | `life` |
| Colour / alpha / size over three keys | `start` / `end`; a hold at either end is kept (`nonlinear`, `clamp`); a rise-and-fall starts at its peak |
| Plane / sphere emitter area | origin box / `orgOnSphere` |
| Speed, variation, cone angle | velocity box |
| Gravity | `gravity` |
| Blend mode | sprite shader `blendFunc` |
| Texture atlas, random cell | one shader per cell, picked at random |
| Texture atlas, animated cell | `animMap` (at most 8 frames, on the shader clock) |
| Spin | `rotation`, `rotationDelta` |

Not converted (listed in the report for each emitter): ribbon emitters (the game has no ribbon that
follows a bone), model particles, drag, particles that follow their bone, the second and third
texture layers, values animated over the model's animation, emitters that switch on and off.

## Maps: *Export Jedi Academy Map* (Maps tab)

Select tiles, pick a terrain texture size (baked textures are needed, not alpha maps) and choose
*Export Jedi Academy Map*. The tiles are exported as OBJ as usual, then a map source is built next to
them in `<map>/wow_<map>_ja/base/`:

- `maps/wow_<map>.map`: a sky hull, player starts, one `misc_model` per tile (solid) and one per placed
  building (WMO, solid) and doodad (M2, not solid unless `jaMapSolidDoodads` is on);
- `models/map_objects/wow_<map>/`: the tiles and models as OBJ in game units;
- `textures/wow_<map>/` and `shaders/wow_<map>.shader`.

Set `jaMapCompiler` to the path of a q3map2-family compiler (Duracrete) to compile the `.bsp` as part
of the export. Without it the `.map` can be opened in Radiant or compiled by hand:

```
duracrete.exe -game ja -fs_basepath <...>/wow_<map>_ja -fs_game base -meta -patchmeta <...>/base/maps/wow_<map>.map
duracrete.exe -game ja -fs_basepath <...>/wow_<map>_ja -fs_game base -light -fast -filter <...>/base/maps/wow_<map>.map
```

Limits: a Jedi Academy map is at most about 130,000 units wide. At the default scale a WoW tile is
16,000 units, so up to roughly 8 × 8 tiles fit; the build stops with a message when the selection is
too large. Liquids, fog, WoW's lights and sounds, and game objects are not converted yet.
