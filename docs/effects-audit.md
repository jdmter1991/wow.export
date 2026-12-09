# M2 effects in wow.export: audit and design

Scope: why particle and ribbon effects were missing from wow.export, how WoW Model
Viewer (WMV) handles them, and how this fork implements them. WMV is GPL-3.0 and
wow.export is MIT: WMV was studied for behaviour and file-format facts only. No WMV
code is copied here; the implementation follows the public format documentation
(wowdev.wiki) and is structured independently.

## 1. Why wow.export rendered no effects

- `M2Loader.parseChunk_MD21` stopped after the attachment lookup table. The header
  entries that follow it (events, lights, cameras, camera lookup, **ribbon emitters**,
  **particle emitters**, texture combiner combos) were commented out, so emitter data
  was never read.
- The `EXPT`, `EXP2` and `PGD1` chunks, which extend particle emitters, were ignored.
- `M2RendererGL` only draws skin sections. It had no emitter state, no dynamic
  geometry and no unlit effect shader. A model made only of emitters (many spell
  models) drew nothing, because `render()` returned early with zero draw calls.
- `updateAnimation()` returned early when no sequence was selected, so nothing could
  tick on a model shown with "No Animation".
- The exporters and the Blender add-on had no effect data to carry.

## 2. M2 structures that were missing

| Structure | Size | Notes |
|---|---|---|
| Ribbon emitter | 176 bytes | bone, position, texture and material index arrays, colour / alpha / height above / height below tracks, edges per second, edge lifetime, gravity, texture rows / cols, texture slot and visibility tracks |
| Particle emitter | 492 bytes (476 without the trailing multi-texture parameters) | flags, position, bone, texture (or three packed 5-bit indices with flag 0x10000000), blend, emitter type, colour index, tile rotation, rows / cols, ten animated tracks, life tracks for colour / alpha / scale / head cell / tail cell, tail length, twinkle, burst, drag, spin, tumble, wind, follow, spline points, enabled track |
| `EXPT` | 12 bytes per emitter | zSource, colour multiplier, alpha multiplier |
| `EXP2` | 28 bytes per emitter | the same plus an alpha cutoff life track |
| `PGD1` | 2 bytes per emitter | geoset the emitter belongs to |

Two details that are easy to get wrong:

- All offsets inside the `MD21` payload are relative to the start of that payload,
  not to the file. `EXP2` and `PGD1` offsets are relative to their own chunk.
- A track holds one timeline per sequence. Timelines of sequences stored in external
  `.anim` files are not in the M2; a track driven by a global sequence always is.

## 3. How WoW Model Viewer does it

WMV has two implementations: the classic C++ / fixed-function one
(`Source/games/wow/particle.cpp`) and a newer Unity runtime
(`Tools/UnityRendererProject/Assets/Scripts/WmvEmitterRuntime.cs`).

- Both assume the single 492-byte retail layout and skip emitters for legacy clients.
- Classic reads exactly three colour / alpha / size keys with the midpoint fixed at
  0.5, uses only the X size, ignores plane spread and the horizontal range, divides
  the emission rate by the lifespan, always picks a random tile, never rotates quads,
  and draws ribbons with a hard-coded additive blend. Its ribbon length uses a
  component count instead of a distance.
- Unity honours the authored key counts and times, per-axis size, tails,
  velocity-oriented quads, material-driven ribbon blending and a deterministic
  random stream. It fades ribbon alpha with age, which is its own addition.
- Neither implements spline emitters, model particles, recursive emitters, zSource,
  wind, twinkle, burst, scale variation, lifespan / rate variation, tile rotation,
  cell tracks, multi-texture scrolling, ribbon gravity / texture slots, or depth
  sorting. Neither reads `EXPT`, `EXP2` or `PGD1`. Emitter tracks are never read
  from `.anim` files.
- Particle colour replacement: an emitter with colour index 11, 12 or 13 takes its
  start / mid / end colours from set 1, 2 or 3 of a `ParticleColor` row (selected by
  `CreatureDisplayInfo.ParticleColorID` or `ItemDisplayInfo.ParticleColorID`) and
  keeps its own alpha ramp.

WMV is therefore a useful reference for what an effect should roughly look like, but
it is not a complete or exact implementation.

## 4. What this fork implements

Three separate parts:

1. **Parsing** — `src/js/3D/loaders/M2EffectsLoader.js`. Called by `M2Loader`; the
   result is `m2.effects` (`particles`, `ribbons`, `issues`). Every array and track is
   bounds-checked against the `MD21` payload. The particle struct size is validated
   by a plausibility score rather than assumed from the version number. Emitter
   tracks of sequences stored in `.anim` files are patched in when the file loads.
   Data is kept as authored (WoW axes, Z up).
2. **Simulation** — `src/js/3D/effects/M2EffectsRuntime.js`. No GL. Fixed 1/60 s
   ticks. Every random value of a particle comes from a hash of (emitter, tick, n),
   so a timestamp always reproduces the same picture. Particle state lives in typed
   array pools; nothing is allocated per particle.
3. **Drawing** — `src/js/3D/renderers/M2EffectsRendererGL.js` and the `m2_effect`
   shader. One dynamic quad batch per emitter, the eight M2 blend modes, no depth
   writes for blended effects, no lighting.

`M2RendererGL` owns an effects renderer when a model has emitters. Effects advance
with the animation clock, stand still while it is paused, keep running when no
sequence is selected, and are rebuilt (by replaying the seconds before the
timestamp) when the timeline is scrubbed.

### Supported

- Plane and sphere emitters; spline emitters as an approximation (particles spawn
  along straight segments between the spline points, reported in diagnostics).
- Emission rate, speed and variation, vertical / horizontal range, lifespan and
  variation, emission area, zSource, gravity (plain and compressed vector), drag.
- Colour, alpha, scale, head cell and tail cell life tracks with authored key times;
  scale variation; `EXPT` / `EXP2` colour and alpha multipliers.
- Texture atlases (rows / cols), random cell, tile rotation, base spin and spin rate.
- Camera-facing quads, emitter-plane quads (flag 0x1000), tail quads.
- Trailing particles and bone-local particles (flags 0x10 / 0x400).
- Enabled track, global sequences, per-sequence tracks.
- Particle colour replacement sets (runtime hook; database lookup is not wired yet).
- Ribbons: bone-following edge history, above / below heights, edges per second,
  edge lifetime, gravity, colour / alpha tracks, texture slot, visibility track,
  blend from the referenced material.

### Not yet implemented (reported, never silently dropped)

- Model particles (`geometryModel`) and recursive emitters (`recursionModel`): parsed
  and kept in the data, not drawn.
- Multi-texture emitters: the three textures are multiplied; the scroll / scale
  parameters are parsed but not applied.
- Twinkle, wind, follow parameters, burst multiplier, `EXP2` alpha cutoff, `PGD1`
  geoset visibility: parsed, not applied.
- Legacy (pre-chunk, MPQ) M2 files: `M2LegacyLoader` is untouched.
- Hermite / bezier track interpolation is sampled linearly.

### Open questions

- Sign convention of compressed gravity vectors.
- Exact meaning of flags 0x20000 / 0x40000 (used here as head / tail selectors).
- Whether flag 0x100 means "particles go up" for sphere emitters in all versions.

These need side-by-side checks against the game or WMV on models that use them.

## 5. Export to Blender (planned)

A versioned JSON sidecar (`Effects.json`) written next to the model: emitter
definitions in authored units and axes, all tracks, texture references, blend modes,
bone names / indices and global sequence lengths. The Blender add-on rebuilds
emitters as objects parented to the armature bones, with Geometry Nodes for
particles and animated meshes for ribbons, and keeps the original data as custom
properties for re-export.

## 6. Jedi Academy (planned)

- Stock JA effects (`.efx`) have start / end / one parameter per value, not multi-key
  curves, and a fixed set of primitives (Particle, OrientedParticle, Tail, Line, ...).
  WoW emitters map to `Particle` / `OrientedParticle` / `Tail` primitives with the
  ramps reduced to start / end (+ parm); atlases map to `animMap` shader stages.
- Bone attachment maps to Ghoul2 bolts (`FX_PlayBoltedEffectID`).
- There is no generic ribbon primitive; weapon trails use the saber trail code.
  A faithful ribbon needs an optional NicJK extension.
- Limits to design for: 256 registered effect files, 24 primitives per effect,
  1800 live primitives, 32 looped effects.
