/*!
	wow.export (https://github.com/Kruithne/wow.export)
	License: MIT

	Turns the parsed effect data of an M2 (particle and ribbon emitters) into a
	plain, versioned object for the "Effects" sidecar that is written next to an
	exported model. Nothing is baked: every track and parameter is kept so the
	effect can be rebuilt (the Blender add-on does this) and edited.

	Units and axes are the authored ones: WoW model space, Z up, angles in
	radians, times in milliseconds. `axisConversion` tells a reader how the
	exported geometry was converted, so emitters can be placed to match.
 */

const { PARTICLE_TRACKS, RIBBON_TRACKS, EMITTER_TYPES } = require('../loaders/M2EffectsLoader');

const EFFECTS_FORMAT = 'wow.export/effects';
const EFFECTS_VERSION = 1;

const BLEND_NAMES = ['opaque', 'alphaKey', 'alpha', 'noAlphaAdd', 'add', 'mod', 'mod2x', 'blendAdd'];

const serialize_track = (track) => {
	if (!track)
		return null;

	return {
		interpolation: track.interpolation,
		globalSequence: track.globalSeq === 0xFFFF ? -1 : track.globalSeq,
		timestamps: track.timestamps.map(t => Array.from(t ?? [])),
		values: track.values.map(v => Array.from(v ?? [], e => (Array.isArray(e) || ArrayBuffer.isView(e)) ? Array.from(e) : e))
	};
};

const serialize_part_track = (pt) => {
	if (!pt)
		return null;

	return {
		times: Array.from(pt.times),
		values: pt.values.map(e => (Array.isArray(e) || ArrayBuffer.isView(e)) ? Array.from(e) : e)
	};
};

const serialize_particle = (p) => {
	const out = {
		index: p.index,
		id: p.id,
		flags: p.flags >>> 0,
		position: Array.from(p.position),
		bone: p.bone,
		textures: p.textures.slice(),
		multiTexture: p.multiTexture,
		geometryModel: p.geometryModel,
		recursionModel: p.recursionModel,
		blendingType: p.blendingType,
		blending: BLEND_NAMES[p.blendingType] ?? 'unknown',
		emitterType: p.emitterType,
		emitter: EMITTER_TYPES[p.emitterType] ?? 'unknown',
		particleColorIndex: p.particleColorIndex,
		particleType: p.particleType,
		headOrTail: p.headOrTail,
		priorityPlane: p.priorityPlane,
		textureRows: p.textureRows,
		textureCols: p.textureCols,
		compressedGravity: p.compressedGravity,
		lifespanVary: p.lifespanVary,
		emissionRateVary: p.emissionRateVary,
		colorTrack: serialize_part_track(p.colorTrack),
		alphaTrack: serialize_part_track(p.alphaTrack),
		scaleTrack: serialize_part_track(p.scaleTrack),
		scaleVary: Array.from(p.scaleVary),
		headCellTrack: serialize_part_track(p.headCellTrack),
		tailCellTrack: serialize_part_track(p.tailCellTrack),
		tailLength: p.tailLength,
		twinkleSpeed: p.twinkleSpeed,
		twinklePercent: p.twinklePercent,
		twinkleScale: Array.from(p.twinkleScale),
		inheritVelocityScale: p.inheritVelocityScale,
		drag: p.drag,
		baseSpin: p.baseSpin,
		baseSpinVary: p.baseSpinVary,
		spin: p.spin,
		spinVary: p.spinVary,
		tumble: { min: Array.from(p.tumble.min), max: Array.from(p.tumble.max) },
		windVector: Array.from(p.windVector),
		windTime: p.windTime,
		followSpeed1: p.followSpeed1,
		followScale1: p.followScale1,
		followSpeed2: p.followSpeed2,
		followScale2: p.followScale2,
		splinePoints: p.splinePoints.map(e => Array.from(e)),
		multiTextureScale: p.multiTextureParamX.slice(),
		multiTextureScrollMid: p.multiTextureParam0.map(e => e.slice()),
		multiTextureScrollRange: p.multiTextureParam1.map(e => e.slice()),
		colorMult: p.colorMult,
		alphaMult: p.alphaMult,
		alphaCutoff: serialize_part_track(p.alphaCutoff),
		zSourceOverride: p.zSourceOverride ?? null,
		geosetID: p.geosetID,
		tracks: {}
	};

	for (const name of PARTICLE_TRACKS)
		out.tracks[name] = serialize_track(p[name]);

	return out;
};

const serialize_ribbon = (r) => {
	const out = {
		index: r.index,
		id: r.id,
		bone: r.bone,
		position: Array.from(r.position),
		textures: Array.from(r.textureIndices),
		materials: Array.from(r.materialIndices),
		edgesPerSecond: r.edgesPerSecond,
		edgeLifetime: r.edgeLifetime,
		gravity: r.gravity,
		textureRows: r.textureRows,
		textureCols: r.textureCols,
		priorityPlane: r.priorityPlane,
		ribbonColorIndex: r.ribbonColorIndex,
		textureTransformLookupIndex: r.textureTransformLookupIndex,
		tracks: {}
	};

	for (const name of RIBBON_TRACKS)
		out.tracks[name] = serialize_track(r[name]);

	return out;
};

/**
 * Build the effects sidecar object for a loaded M2.
 * @param {M2Loader} m2
 * @param {object} [options]
 * @param {Map<number, string>|object} [options.textureFiles] texture index -> exported file (relative to the sidecar)
 * @param {Array<string>} [options.boneNames] names the exported skeleton uses, by bone index
 * @param {object} [options.skeleton] loader that holds the bones/sequences when they live in a .skel file
 * @returns {object|null} null when the model has no emitters
 */
const build_effects_export = (m2, options = {}) => {
	const effects = m2.effects;
	if (!effects || (effects.particles.length === 0 && effects.ribbons.length === 0))
		return null;

	const skeleton = options.skeleton ?? m2;
	const sequences = skeleton.animations ?? m2.animations ?? [];
	const bones = skeleton.bones ?? m2.bones ?? [];

	const texture_files = options.textureFiles;
	const get_texture_file = (index) => {
		if (!texture_files)
			return null;

		return (texture_files instanceof Map ? texture_files.get(index) : texture_files[index]) ?? null;
	};

	// only the textures emitters use
	const used = new Set();
	for (const p of effects.particles) {
		for (const t of p.textures)
			used.add(t);
	}

	for (const r of effects.ribbons) {
		for (const t of r.textureIndices)
			used.add(t);
	}

	const textures = [];
	for (const index of Array.from(used).sort((a, b) => a - b)) {
		const texture = m2.textures?.[index];
		textures.push({
			index,
			fileDataID: texture?.fileDataID ?? 0,
			type: m2.textureTypes?.[index] ?? 0,
			flags: texture?.flags ?? 0,
			file: get_texture_file(index)
		});
	}

	// bones referenced by emitters, with what a reader needs to place an emitter
	const used_bones = new Set();
	for (const p of effects.particles)
		used_bones.add(p.bone);

	for (const r of effects.ribbons)
		used_bones.add(r.bone);

	const bone_info = [];
	for (const index of Array.from(used_bones).sort((a, b) => a - b)) {
		const bone = bones[index];
		if (!bone)
			continue;

		// pivots are stored converted to Y-up by the loader; give them back as authored (Z up)
		const pivot = bone.pivot ? [bone.pivot[0], -bone.pivot[2], bone.pivot[1]] : [0, 0, 0];
		bone_info.push({
			index,
			name: options.boneNames?.[index] ?? null,
			parent: bone.parentBone,
			flags: bone.flags,
			pivot
		});
	}

	return {
		format: EFFECTS_FORMAT,
		version: EFFECTS_VERSION,
		model: m2.name,
		m2Version: m2.version,
		units: { length: 'wow yards', angle: 'radians', time: 'milliseconds', color: '0-255', alpha: '0-1' },
		axes: 'WoW model space as authored: +X forward, +Y left, +Z up',
		axisConversion: 'exported geometry uses (x, z, -y)',
		globalSequences: Array.from(m2.globalLoops ?? []),
		sequences: sequences.map((s, i) => ({ index: i, id: s.id, variation: s.variationIndex, duration: s.duration, flags: s.flags })),
		materials: (m2.materials ?? []).map(m => ({ flags: m.flags, blendingMode: m.blendingMode })),
		textures,
		bones: bone_info,
		particleStructSize: effects.particleStructSize,
		particles: effects.particles.map(serialize_particle),
		ribbons: effects.ribbons.map(serialize_ribbon),
		issues: effects.issues.slice()
	};
};

module.exports = { EFFECTS_FORMAT, EFFECTS_VERSION, build_effects_export };
