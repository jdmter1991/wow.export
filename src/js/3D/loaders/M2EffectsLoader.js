/*!
	wow.export (https://github.com/Kruithne/wow.export)
	License: MIT

	Parsing of M2 effect structures: particle emitters and ribbon emitters,
	together with the chunks that extend them (EXPT, EXP2, PGD1).

	Layouts follow the public format documentation (https://wowdev.wiki/M2).
	Every read is bounds-checked against the MD21 payload; nothing here throws
	on bad data. Problems are collected in `effects.issues` so the caller can
	show them instead of silently dropping an emitter.

	All vectors are stored exactly as authored (WoW model space, Z up). The
	renderer and the exporters convert where they need to.
 */

const { M2Track } = require('./M2Generics');

const RIBBON_SIZE = 176;
const PARTICLE_SIZE_WRATH = 476;
const PARTICLE_SIZE_CATA = 492;

const TRACK_SIZE = 20;

const VALUE_SIZES = { float: 4, float2: 8, float3: 12, uint16: 2, fixed16: 2, uint8: 1, int16: 2, uint32: 4 };

// names follow the public format documentation (wowdev.wiki/M2#Particle_Flags)
const PARTICLE_FLAGS = {
	SHADED: 0x1,
	SORT_PARTICLES: 0x2,
	VELOCITY_ORIENT: 0x4,
	UNFOGGED: 0x8,
	WORLD_SPACE: 0x10,
	INHERIT_BONE_SCALE: 0x20,
	INHERIT_VELOCITY: 0x40,
	IMPLOSION_FILTER: 0x80,
	HEMISPHERE_UP: 0x100,
	NEGATE_SPIN_RANDOM: 0x200,
	CLAMP_TAIL_TO_AGE: 0x400,
	XY_QUAD: 0x1000,
	PROJECT_PARTICLE: 0x2000,
	FOLLOW_POSITION: 0x4000,
	SQUIRT: 0x8000,
	RANDOM_TEXTURE: 0x10000,
	HEAD_STYLE: 0x20000,
	TAIL_STYLE: 0x40000,
	UNSCALED_SIZE_VARIATION: 0x80000,
	REFRACTION: 0x100000,
	RANDOM_FLIPBOOK_START: 0x200000,
	COMPRESSED_GRAVITY: 0x800000,
	BONE_GENERATOR: 0x1000000,
	MULTI_TEXTURE: 0x10000000,
	MULTI_TEXTURE_MODX4: 0x20000000,
	MULTI_TEXTURE_3_COLORS: 0x40000000,
	DYNAMIC_WIND: 0x80000000
};

const EMITTER_TYPES = { 1: 'plane', 2: 'sphere', 3: 'spline', 4: 'bone' };

/**
 * Read a single value of the given type.
 * @param {BufferWrapper} data
 * @param {string} type
 */
const read_value = (data, type) => {
	switch (type) {
		case 'float': return data.readFloatLE();
		case 'float2': return data.readFloatLE(2);
		case 'float3': return data.readFloatLE(3);
		case 'uint16': return data.readUInt16LE();
		case 'int16': return data.readInt16LE();
		case 'fixed16': return data.readInt16LE() / 32767;
		case 'uint8': return data.readUInt8();
		case 'uint32': return data.readUInt32LE();
	}

	throw new Error('Unhandled M2 effect value type: ' + type);
};

class EffectReader {
	/**
	 * @param {BufferWrapper} data
	 * @param {number} base Start of the MD20 header inside the buffer.
	 * @param {number} end End of the MD21 payload inside the buffer.
	 * @param {Array} sequences Model sequences (may be empty for .skel models).
	 * @param {number} global_loop_count
	 * @param {Array} issues
	 */
	constructor(data, base, end, sequences, global_loop_count, issues) {
		this.data = data;
		this.base = base;
		this.end = end;
		this.sequences = sequences ?? [];
		this.global_loop_count = global_loop_count;
		this.issues = issues;
		this.context = '';
	}

	issue(message) {
		this.issues.push(this.context.length > 0 ? this.context + ': ' + message : message);
	}

	/**
	 * Check that `count` elements of `size` bytes at a payload-relative offset are in bounds.
	 */
	in_bounds(offset, count, size) {
		if (count === 0)
			return true;

		const start = this.base + offset;
		return offset > 0 && start + (count * size) <= this.end && count < 0x1000000;
	}

	read_array_header() {
		return { count: this.data.readUInt32LE(), offset: this.data.readUInt32LE() };
	}

	/**
	 * Read an M2Array of plain values.
	 */
	read_array(type, label) {
		const header = this.read_array_header();
		if (header.count === 0)
			return [];

		const size = VALUE_SIZES[type];
		if (!this.in_bounds(header.offset, header.count, size)) {
			this.issue(label + ' array is out of bounds (count ' + header.count + ', offset ' + header.offset + ')');
			return [];
		}

		const data = this.data;
		const resume = data.offset;
		data.seek(this.base + header.offset);

		const out = new Array(header.count);
		for (let i = 0; i < header.count; i++)
			out[i] = read_value(data, type);

		data.seek(resume);
		return out;
	}

	/**
	 * Read a null-terminated string stored as an M2Array<char>.
	 */
	read_string(label) {
		const header = this.read_array_header();
		if (header.count === 0)
			return '';

		if (!this.in_bounds(header.offset, header.count, 1)) {
			this.issue(label + ' string is out of bounds');
			return '';
		}

		const data = this.data;
		const resume = data.offset;
		data.seek(this.base + header.offset);
		const value = data.readString(header.count).replace(/\0/g, '');
		data.seek(resume);
		return value;
	}

	/**
	 * Read one half (timestamps or values) of an M2Track.
	 * Timelines whose data lives in an external .anim file are left empty and
	 * their {count, offset} is kept so they can be patched once the file is loaded.
	 */
	read_track_half(type, is_global, label) {
		const outer = this.read_array_header();
		const arr = new Array(outer.count);
		const offsets = new Array(outer.count);

		if (outer.count === 0)
			return { arr, offsets };

		if (!this.in_bounds(outer.offset, outer.count, 8)) {
			this.issue(label + ' track is out of bounds (' + outer.count + ' timelines at ' + outer.offset + ')');
			return { arr: [], offsets: [] };
		}

		const data = this.data;
		const resume = data.offset;
		const size = VALUE_SIZES[type];

		for (let i = 0; i < outer.count; i++) {
			data.seek(this.base + outer.offset + (i * 8));
			const count = data.readUInt32LE();
			const offset = data.readUInt32LE();

			offsets[i] = { count, offset };
			arr[i] = [];

			if (count === 0)
				continue;

			const sequence = this.sequences[i];
			const is_external = !is_global && sequence !== undefined && (sequence.flags & 0x20) === 0;
			if (is_external)
				continue;

			if (!this.in_bounds(offset, count, size)) {
				// With no sequence table (models using a .skel file) this is the
				// only way to tell that the data sits in an .anim file.
				if (sequence !== undefined || is_global)
					this.issue(label + ' timeline ' + i + ' is out of bounds (count ' + count + ', offset ' + offset + ')');

				continue;
			}

			data.seek(this.base + offset);
			const values = arr[i] = new Array(count);
			for (let j = 0; j < count; j++)
				values[j] = read_value(data, type);
		}

		data.seek(resume);
		return { arr, offsets };
	}

	/**
	 * Read an M2Track.
	 * @returns {M2Track} with an extra `valueType` property.
	 */
	read_track(type, label) {
		const interpolation = this.data.readUInt16LE();
		const global_seq = this.data.readUInt16LE();
		const is_global = global_seq !== 0xFFFF && global_seq < this.global_loop_count;

		if (global_seq !== 0xFFFF && !is_global)
			this.issue(label + ' track uses global sequence ' + global_seq + ' but the model has ' + this.global_loop_count);

		const times = this.read_track_half('uint32', is_global, label);
		const values = this.read_track_half(type, is_global, label);

		const track = new M2Track(global_seq, interpolation, times.arr, values.arr, times.offsets, values.offsets);
		track.valueType = type;
		return track;
	}

	/**
	 * Read an M2PartTrack ("FBlock"): keys spread over a particle's life,
	 * with times normalised to 0..1.
	 */
	read_part_track(type, label) {
		const times = this.read_array('fixed16', label + ' times');
		const values = this.read_array(type, label + ' values');

		if (times.length !== values.length) {
			this.issue(label + ' has ' + times.length + ' times but ' + values.length + ' values');
			const n = Math.min(times.length, values.length);
			times.length = n;
			values.length = n;
		}

		return { times, values };
	}
}

/**
 * Parse one ribbon emitter at the current offset.
 */
const read_ribbon = (r, index, version) => {
	const data = r.data;
	const start = data.offset;
	r.context = 'ribbon ' + index;

	const ribbon = {
		index,
		id: data.readInt32LE(),
		bone: data.readUInt32LE(),
		position: data.readFloatLE(3),
		textureIndices: r.read_array('uint16', 'texture index'),
		materialIndices: r.read_array('uint16', 'material index'),
		color: r.read_track('float3', 'color'),
		alpha: r.read_track('fixed16', 'alpha'),
		heightAbove: r.read_track('float', 'height above'),
		heightBelow: r.read_track('float', 'height below'),
		edgesPerSecond: data.readFloatLE(),
		edgeLifetime: data.readFloatLE(),
		gravity: data.readFloatLE(),
		textureRows: data.readUInt16LE(),
		textureCols: data.readUInt16LE(),
		texSlot: r.read_track('uint16', 'texture slot'),
		visibility: r.read_track('uint8', 'visibility'),
		priorityPlane: data.readInt16LE(),
		ribbonColorIndex: data.readUInt8(),
		textureTransformLookupIndex: data.readUInt8()
	};

	if (data.offset - start !== RIBBON_SIZE)
		throw new Error('Ribbon emitter size mismatch: ' + (data.offset - start));

	return ribbon;
};

/**
 * Parse one particle emitter at the current offset.
 */
const read_particle = (r, index, struct_size) => {
	const data = r.data;
	const start = data.offset;
	r.context = 'particle ' + index;

	const p = { index };
	p.id = data.readInt32LE();
	p.flags = data.readUInt32LE();
	p.position = data.readFloatLE(3);
	p.bone = data.readUInt16LE();

	const texture = data.readUInt16LE();
	p.textureRaw = texture;

	p.geometryModel = r.read_string('geometry model');
	p.recursionModel = r.read_string('recursion model');

	p.blendingType = data.readUInt8();
	p.emitterType = data.readUInt8();
	p.particleColorIndex = data.readUInt16LE();

	const b0 = data.readUInt8();
	const b1 = data.readUInt8();

	p.multiTexture = (p.flags & PARTICLE_FLAGS.MULTI_TEXTURE) !== 0;
	if (p.multiTexture) {
		// three 5-bit texture indices packed into one value
		p.textures = [texture & 0x1F, (texture >> 5) & 0x1F, (texture >> 10) & 0x1F];
		// scale of the second and third texture layer (2.5 fixed point)
		p.multiTextureParamX = [b0 / 32, b1 / 32];
		p.particleType = 0;
		p.headOrTail = 0;
	} else {
		p.textures = [texture];
		p.multiTextureParamX = [0, 0];
		p.particleType = b0;
		p.headOrTail = b1;
	}

	p.priorityPlane = data.readInt16LE();
	p.textureRows = data.readUInt16LE();
	p.textureCols = data.readUInt16LE();

	p.emissionSpeed = r.read_track('float', 'emission speed');
	p.speedVariation = r.read_track('float', 'speed variation');
	p.verticalRange = r.read_track('float', 'vertical range');
	p.horizontalRange = r.read_track('float', 'horizontal range');

	// gravity is a float, or (flag 0x800000) a compressed direction vector in the same four bytes
	p.compressedGravity = (p.flags & PARTICLE_FLAGS.COMPRESSED_GRAVITY) !== 0;
	p.gravity = r.read_track(p.compressedGravity ? 'uint32' : 'float', 'gravity');

	p.lifespan = r.read_track('float', 'lifespan');
	p.lifespanVary = data.readFloatLE();
	p.emissionRate = r.read_track('float', 'emission rate');
	p.emissionRateVary = data.readFloatLE();
	// plane: width and length of the area; sphere: maximum and minimum radius
	p.emissionAreaWidth = r.read_track('float', 'emission area width');
	p.emissionAreaLength = r.read_track('float', 'emission area length');
	p.zSource = r.read_track('float', 'z source');

	p.colorTrack = r.read_part_track('float3', 'color');
	p.alphaTrack = r.read_part_track('fixed16', 'alpha');
	p.scaleTrack = r.read_part_track('float2', 'scale');
	p.scaleVary = data.readFloatLE(2);
	p.headCellTrack = r.read_part_track('uint16', 'head cell');
	p.tailCellTrack = r.read_part_track('uint16', 'tail cell');

	p.tailLength = data.readFloatLE();
	p.twinkleSpeed = data.readFloatLE();
	p.twinklePercent = data.readFloatLE();
	p.twinkleScale = data.readFloatLE(2);
	p.inheritVelocityScale = data.readFloatLE();
	p.drag = data.readFloatLE();
	p.baseSpin = data.readFloatLE();
	p.baseSpinVary = data.readFloatLE();
	p.spin = data.readFloatLE();
	p.spinVary = data.readFloatLE();
	p.tumble = { min: data.readFloatLE(3), max: data.readFloatLE(3) };
	p.windVector = data.readFloatLE(3);
	p.windTime = data.readFloatLE();
	p.followSpeed1 = data.readFloatLE();
	p.followScale1 = data.readFloatLE();
	p.followSpeed2 = data.readFloatLE();
	p.followScale2 = data.readFloatLE();
	p.splinePoints = r.read_array('float3', 'spline points');
	p.enabled = r.read_track('uint8', 'enabled');

	if (struct_size >= PARTICLE_SIZE_CATA) {
		// 6.9 fixed point vectors
		const fp = () => [data.readUInt16LE() / 512, data.readUInt16LE() / 512];
		// scroll speed of the second and third texture layer: middle value and random range
		p.multiTextureParam0 = [fp(), fp()];
		p.multiTextureParam1 = [fp(), fp()];
	} else {
		p.multiTextureParam0 = [[0, 0], [0, 0]];
		p.multiTextureParam1 = [[0, 0], [0, 0]];
	}

	if (data.offset - start !== struct_size)
		throw new Error('Particle emitter size mismatch: ' + (data.offset - start) + ' != ' + struct_size);

	// values supplied by the EXPT/EXP2 chunks when present
	p.colorMult = 1;
	p.alphaMult = 1;
	p.alphaCutoff = null;
	p.geosetID = 0;

	return p;
};

/**
 * Decide how plausible a parsed emitter is. Used to validate the struct size
 * instead of trusting the version number alone.
 */
const particle_plausibility = (p, bone_count, texture_count) => {
	let score = 0;

	if (p.bone === 0xFFFF || bone_count === 0 || p.bone < bone_count)
		score++;

	if (p.blendingType <= 7)
		score++;

	if (p.emitterType >= 1 && p.emitterType <= 4)
		score++;

	if (p.textureRows > 0 && p.textureRows <= 64 && p.textureCols > 0 && p.textureCols <= 64)
		score++;

	if (p.position.every(v => Number.isFinite(v) && Math.abs(v) < 100000))
		score++;

	if (Number.isFinite(p.drag) && Number.isFinite(p.tailLength) && Math.abs(p.drag) < 10000)
		score++;

	if (p.textures.every(t => texture_count === 0 || t < texture_count))
		score++;

	return score;
};

const PLAUSIBILITY_MAX = 7;

/**
 * Try to read every particle emitter with a given struct size.
 * @returns {{ emitters: Array, issues: Array, score: number }|null}
 */
const try_read_particles = (m2, data, base, end, header, struct_size) => {
	if (base + header.offset + (header.count * struct_size) > end)
		return null;

	const issues = [];
	const r = new EffectReader(data, base, end, m2.animations, m2.globalLoops?.length ?? 0, issues);
	const emitters = new Array(header.count);
	const bone_count = m2.bones?.length ?? 0;
	const texture_count = m2.textures?.length ?? 0;

	let score = 0;
	for (let i = 0; i < header.count; i++) {
		data.seek(base + header.offset + (i * struct_size));
		emitters[i] = read_particle(r, i, struct_size);
		score += particle_plausibility(emitters[i], bone_count, texture_count);
	}

	return { emitters, issues, score: header.count > 0 ? score / (header.count * PLAUSIBILITY_MAX) : 1 };
};

/**
 * Parse the effect section of an MD20 header. Expects the buffer to sit right
 * after the attachment lookup table (at the `events` array).
 *
 * @param {M2Loader} m2 Needs version, flags, animations, globalLoops, bones, textures.
 * @param {BufferWrapper} data
 * @param {number} base Start of the MD20 header.
 * @param {number} end End of the MD21 payload.
 * @returns {object} effects
 */
const parse_md20_effects = (m2, data, base, end) => {
	const effects = {
		version: m2.version,
		ribbons: [],
		particles: [],
		particleStructSize: 0,
		textureCombinerCombos: [],
		issues: [],
		hasEXPT: false,
		hasEXP2: false,
		hasPGD1: false
	};

	const resume = data.offset;

	try {
		if (data.offset + 48 > end) {
			effects.issues.push('M2 header ends before the ribbon/particle entries');
			return effects;
		}

		data.move(8); // events
		data.move(8); // lights
		data.move(8); // cameras
		data.move(8); // camera lookup

		const ribbon_header = { count: data.readUInt32LE(), offset: data.readUInt32LE() };
		const particle_header = { count: data.readUInt32LE(), offset: data.readUInt32LE() };

		if ((m2.flags & 0x8) !== 0 && data.offset + 8 <= end) {
			const r = new EffectReader(data, base, end, m2.animations, 0, effects.issues);
			r.context = 'texture combiner combos';
			effects.textureCombinerCombos = r.read_array('uint16', 'combo');
		}

		// ribbons
		if (ribbon_header.count > 0) {
			if (base + ribbon_header.offset + (ribbon_header.count * RIBBON_SIZE) > end || ribbon_header.offset === 0) {
				effects.issues.push('ribbon emitter array is out of bounds (count ' + ribbon_header.count + ')');
			} else {
				const r = new EffectReader(data, base, end, m2.animations, m2.globalLoops?.length ?? 0, effects.issues);
				for (let i = 0; i < ribbon_header.count; i++) {
					data.seek(base + ribbon_header.offset + (i * RIBBON_SIZE));
					effects.ribbons.push(read_ribbon(r, i, m2.version));
				}
			}
		}

		// particles: validate the struct size rather than assuming one
		if (particle_header.count > 0) {
			if (particle_header.offset === 0 || base + particle_header.offset >= end) {
				effects.issues.push('particle emitter array is out of bounds (count ' + particle_header.count + ')');
			} else {
				const preferred = m2.version >= 265 ? PARTICLE_SIZE_CATA : PARTICLE_SIZE_WRATH;
				const other = preferred === PARTICLE_SIZE_CATA ? PARTICLE_SIZE_WRATH : PARTICLE_SIZE_CATA;

				let best = try_read_particles(m2, data, base, end, particle_header, preferred);
				let best_size = preferred;

				if (best === null || best.score < 0.95) {
					const alt = try_read_particles(m2, data, base, end, particle_header, other);
					if (alt !== null && (best === null || alt.score > best.score)) {
						effects.issues.push('particle emitters did not validate as ' + preferred + ' byte structures; read as ' + other + ' bytes instead');
						best = alt;
						best_size = other;
					}
				}

				if (best === null) {
					effects.issues.push('particle emitter array is out of bounds (count ' + particle_header.count + ')');
				} else {
					if (best.score < 0.8)
						effects.issues.push('particle emitters look implausible (score ' + best.score.toFixed(2) + '); the data may use an unknown layout');

					effects.particles = best.emitters;
					effects.particleStructSize = best_size;
					for (const issue of best.issues)
						effects.issues.push(issue);
				}
			}
		}
	} catch (e) {
		effects.issues.push('effect parsing stopped: ' + e.message);
	} finally {
		data.seek(resume);
	}

	return effects;
};

/**
 * Parse an EXPT chunk (Legion): zSource, colorMult and alphaMult per particle emitter.
 */
const parse_chunk_expt = (effects, data, chunk_size) => {
	const count = Math.floor(chunk_size / 12);
	effects.hasEXPT = true;

	for (let i = 0; i < count && i < effects.particles.length; i++) {
		const p = effects.particles[i];
		p.zSourceOverride = data.readFloatLE();
		p.colorMult = data.readFloatLE();
		p.alphaMult = data.readFloatLE();
	}

	if (count !== effects.particles.length)
		effects.issues.push('EXPT chunk has ' + count + ' entries for ' + effects.particles.length + ' particle emitters');
};

/**
 * Parse an EXP2 chunk: the EXPT values plus an alpha cutoff track per emitter.
 * Offsets are relative to the start of the chunk payload.
 */
const parse_chunk_exp2 = (effects, data, chunk_size) => {
	const base = data.offset;
	const end = base + chunk_size;
	effects.hasEXP2 = true;

	if (chunk_size < 8)
		return;

	const count = data.readUInt32LE();
	const offset = data.readUInt32LE();

	if (count === 0)
		return;

	if (base + offset + (count * 28) > end) {
		effects.issues.push('EXP2 chunk content is out of bounds');
		return;
	}

	const r = new EffectReader(data, base, end, [], 0, effects.issues);
	for (let i = 0; i < count && i < effects.particles.length; i++) {
		const p = effects.particles[i];
		data.seek(base + offset + (i * 28));
		r.context = 'particle ' + i + ' EXP2';

		p.zSourceOverride = data.readFloatLE();
		p.colorMult = data.readFloatLE();
		p.alphaMult = data.readFloatLE();
		p.alphaCutoff = r.read_part_track('fixed16', 'alpha cutoff');
	}

	if (count !== effects.particles.length)
		effects.issues.push('EXP2 chunk has ' + count + ' entries for ' + effects.particles.length + ' particle emitters');
};

/**
 * Parse a PGD1 chunk: the geoset each particle emitter belongs to.
 */
const parse_chunk_pgd1 = (effects, data, chunk_size) => {
	const base = data.offset;
	effects.hasPGD1 = true;

	if (chunk_size < 8)
		return;

	const count = data.readUInt32LE();
	const offset = data.readUInt32LE();

	if (base + offset + (count * 2) > base + chunk_size) {
		effects.issues.push('PGD1 chunk content is out of bounds');
		return;
	}

	data.seek(base + offset);
	for (let i = 0; i < count && i < effects.particles.length; i++)
		effects.particles[i].geosetID = data.readUInt16LE();
};

/**
 * Tracks of an emitter that can hold per-sequence data in an .anim file.
 */
const PARTICLE_TRACKS = [
	'emissionSpeed', 'speedVariation', 'verticalRange', 'horizontalRange', 'gravity', 'lifespan',
	'emissionRate', 'emissionAreaWidth', 'emissionAreaLength', 'zSource', 'enabled'
];

const RIBBON_TRACKS = ['color', 'alpha', 'heightAbove', 'heightBelow', 'texSlot', 'visibility'];

/**
 * Fill the timelines of one sequence from an external .anim buffer.
 * @param {object} effects
 * @param {number} anim_index
 * @param {BufferWrapper} anim_buffer
 */
const patch_effects_animation = (effects, anim_index, anim_buffer) => {
	if (!effects)
		return;

	const patch = (track) => {
		const ts_info = track.timestampOffsets?.[anim_index];
		const val_info = track.valueOffsets?.[anim_index];
		if (!ts_info || !val_info || ts_info.count === 0 || val_info.count === 0)
			return;

		if (track.timestamps[anim_index]?.length > 0)
			return;

		const size = VALUE_SIZES[track.valueType];
		if (ts_info.offset + (ts_info.count * 4) > anim_buffer.byteLength || val_info.offset + (val_info.count * size) > anim_buffer.byteLength)
			return;

		anim_buffer.seek(ts_info.offset);
		track.timestamps[anim_index] = anim_buffer.readUInt32LE(ts_info.count);

		anim_buffer.seek(val_info.offset);
		const values = track.values[anim_index] = new Array(val_info.count);
		for (let i = 0; i < val_info.count; i++)
			values[i] = read_value(anim_buffer, track.valueType);
	};

	for (const p of effects.particles) {
		for (const name of PARTICLE_TRACKS)
			patch(p[name]);
	}

	for (const ribbon of effects.ribbons) {
		for (const name of RIBBON_TRACKS)
			patch(ribbon[name]);
	}
};

module.exports = {
	RIBBON_SIZE,
	PARTICLE_SIZE_WRATH,
	PARTICLE_SIZE_CATA,
	PARTICLE_FLAGS,
	EMITTER_TYPES,
	PARTICLE_TRACKS,
	RIBBON_TRACKS,
	parse_md20_effects,
	parse_chunk_expt,
	parse_chunk_exp2,
	parse_chunk_pgd1,
	patch_effects_animation
};
