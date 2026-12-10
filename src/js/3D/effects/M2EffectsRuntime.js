/*!
	wow.export (https://github.com/Kruithne/wow.export)
	License: MIT

	Simulation of M2 particle and ribbon emitters. No GL in here: this module
	turns parsed emitter data (see loaders/M2EffectsLoader.js) plus a set of
	bone matrices into quads (position, uv, colour) that a renderer can draw
	and an exporter can sample.

	Space: everything is simulated in the renderer's model space, which is
	WoW model space with the axes swapped to Y-up: (x, y, z) -> (x, z, -y).

	Time: the simulation advances in fixed ticks (TICK seconds). Every random
	number a particle uses is derived from (emitter, tick, n), so rebuilding
	the state for a timestamp always gives the same picture.
 */

const { PARTICLE_FLAGS } = require('../loaders/M2EffectsLoader');

const TICK = 1 / 60;
const TICK_MS = 1000 / 60;

const P_STRIDE = 24;
const P_PX = 0, P_PY = 1, P_PZ = 2, P_VX = 3, P_VY = 4, P_VZ = 5, P_AGE = 6, P_LIFE = 7;
const P_SX = 8, P_SY = 9, P_SPIN0 = 10, P_SPINRATE = 11, P_CELL = 12, P_OX = 13, P_OY = 14, P_OZ = 15;
// multi-texture emitters: start offset and scroll speed of layers 2 and 3 (u, v each)
const P_T1U = 16, P_T1V = 17, P_T2U = 18, P_T2V = 19, P_T1DU = 20, P_T1DV = 21, P_T2DU = 22, P_T2DV = 23;

const R_STRIDE = 8;

const VERTEX_FLOATS = 13; // position (3), uv (2), colour (4), uv of layer 2 (2), uv of layer 3 (2)

const DEFAULT_MAX_PARTICLES = 4096;
const MAX_RIBBON_EDGES = 1024;

const COMPRESSED_GRAVITY_SCALE = 0.04238648;

/**
 * Small deterministic generator (mulberry32).
 */
const make_rng = (seed) => {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6D2B79F5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
};

const hash3 = (a, b, c) => {
	let h = 0x811C9DC5;
	h = Math.imul(h ^ (a >>> 0), 0x01000193);
	h = Math.imul(h ^ (b >>> 0), 0x01000193);
	h = Math.imul(h ^ (c >>> 0), 0x01000193);
	h ^= h >>> 15;
	return h >>> 0;
};

/**
 * Sample an M2Track.
 * @param {M2Track} track
 * @param {number} anim_index
 * @param {number} time_ms Time inside the playing sequence.
 * @param {object} clock { global_ms, global_loops }
 * @param {*} fallback Returned when the track holds no keys.
 */
const sample_track = (track, anim_index, time_ms, clock, fallback) => {
	if (!track || track.timestamps.length === 0)
		return fallback;

	let times, values, t = time_ms;

	const gs = track.globalSeq;
	if (gs !== 0xFFFF && gs < clock.global_loops.length) {
		times = track.timestamps[0];
		values = track.values[0];
		const loop = clock.global_loops[gs];
		t = loop > 0 ? clock.global_ms % loop : 0;
	} else {
		times = track.timestamps[anim_index];
		values = track.values[anim_index];

		if (!times || times.length === 0) {
			times = track.timestamps[0];
			values = track.values[0];
		}
	}

	if (!times || times.length === 0 || !values || values.length === 0)
		return fallback;

	const n = Math.min(times.length, values.length);
	if (n === 1 || t <= times[0])
		return values[0];

	if (t >= times[n - 1])
		return values[n - 1];

	let lo = 0, hi = n - 1;
	while (hi - lo > 1) {
		const mid = (lo + hi) >> 1;
		if (times[mid] <= t)
			lo = mid;
		else
			hi = mid;
	}

	const v1 = values[lo];
	if (track.interpolation === 0)
		return v1;

	const v2 = values[hi];
	const span = times[hi] - times[lo];
	const f = span > 0 ? (t - times[lo]) / span : 0;

	if (typeof v1 === 'number')
		return v1 + (v2 - v1) * f;

	const out = new Array(v1.length);
	for (let i = 0; i < v1.length; i++)
		out[i] = v1[i] + (v2[i] - v1[i]) * f;

	return out;
};

/**
 * Largest value a float track can take (used to size buffers and warm-up time).
 */
const track_max = (track, fallback) => {
	let max = -Infinity;
	if (track) {
		for (const values of track.values) {
			for (const v of values) {
				if (typeof v === 'number' && v > max)
					max = v;
			}
		}
	}

	return max === -Infinity ? fallback : max;
};

/**
 * Sample a life track ("FBlock"): keys at normalised life 0..1.
 * Scalar result written to return value; vectors written into `out`.
 */
const sample_part_scalar = (pt, t, fallback) => {
	const times = pt.times, values = pt.values;
	const n = values.length;
	if (n === 0)
		return fallback;

	if (n === 1 || t <= times[0])
		return values[0];

	if (t >= times[n - 1])
		return values[n - 1];

	for (let i = 1; i < n; i++) {
		if (t < times[i]) {
			const span = times[i] - times[i - 1];
			const f = span > 0 ? (t - times[i - 1]) / span : 0;
			return values[i - 1] + (values[i] - values[i - 1]) * f;
		}
	}

	return values[n - 1];
};

const sample_part_vec = (pt, t, out, size, fallback) => {
	const times = pt.times, values = pt.values;
	const n = values.length;
	if (n === 0) {
		for (let k = 0; k < size; k++)
			out[k] = fallback;

		return;
	}

	let a = values[n - 1], b = a, f = 0;
	if (n === 1 || t <= times[0]) {
		a = b = values[0];
	} else if (t < times[n - 1]) {
		for (let i = 1; i < n; i++) {
			if (t < times[i]) {
				a = values[i - 1];
				b = values[i];
				const span = times[i] - times[i - 1];
				f = span > 0 ? (t - times[i - 1]) / span : 0;
				break;
			}
		}
	}

	for (let k = 0; k < size; k++)
		out[k] = a[k] + (b[k] - a[k]) * f;
};

/** Cell tracks are stepped, not blended. */
const sample_part_step = (pt, t) => {
	const times = pt.times, values = pt.values;
	const n = values.length;
	if (n === 0)
		return 0;

	let v = values[0];
	for (let i = 1; i < n; i++) {
		if (t >= times[i])
			v = values[i];
		else
			break;
	}

	return v;
};

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

class ParticleEmitter {
	/**
	 * @param {object} def Parsed emitter.
	 * @param {number} bone_count
	 * @param {number} max_particles
	 */
	constructor(def, bone_count, max_particles) {
		this.def = def;
		this.index = def.index;
		this.flags = def.flags;

		this.bone = def.bone;
		this.bone_valid = def.bone < bone_count;

		this.rows = Math.max(1, def.textureRows);
		this.cols = Math.max(1, def.textureCols);
		this.cells = this.rows * this.cols;

		// without the world-space flag, particles live in the bone's space and move with it
		this.bone_local = (def.flags & PARTICLE_FLAGS.WORLD_SPACE) === 0;
		this.velocity_orient = (def.flags & PARTICLE_FLAGS.VELOCITY_ORIENT) !== 0;
		this.inherit_bone_scale = (def.flags & PARTICLE_FLAGS.INHERIT_BONE_SCALE) !== 0;
		this.clamp_tail = (def.flags & PARTICLE_FLAGS.CLAMP_TAIL_TO_AGE) !== 0;
		this.xy_quad = (def.flags & PARTICLE_FLAGS.XY_QUAD) !== 0;
		this.random_cell = (def.flags & (PARTICLE_FLAGS.RANDOM_TEXTURE | PARTICLE_FLAGS.RANDOM_FLIPBOOK_START)) !== 0;

		const tail_flag = (def.flags & PARTICLE_FLAGS.TAIL_STYLE) !== 0;
		const head_flag = (def.flags & PARTICLE_FLAGS.HEAD_STYLE) !== 0;
		this.draw_tail = tail_flag || def.headOrTail === 1 || def.headOrTail === 2;
		this.draw_head = head_flag || def.headOrTail === 2 || !this.draw_tail;

		this.supported = def.emitterType >= 1 && def.emitterType <= 3;
		this.approximate = def.emitterType === 3;

		const max_rate = track_max(def.emissionRate, 0) + Math.abs(def.emissionRateVary);
		this.max_life = Math.max(0, track_max(def.lifespan, 0) + Math.abs(def.lifespanVary));

		const wanted = Math.ceil(max_rate * this.max_life * 1.25) + 8;
		this.wanted = wanted;
		this.capacity = Math.max(8, Math.min(wanted, max_particles));
		this.data = new Float32Array(this.capacity * P_STRIDE);
		this.count = 0;
		this.spawn_acc = 0;
		this.skipped = 0;
		this.active = false;

		this.emitter_scale = 1;
		this.matrix = IDENTITY;

		this._color = [1, 1, 1];
		this._scale = [1, 1];
		this._order = null;
	}

	reset() {
		this.count = 0;
		this.spawn_acc = 0;
		this.skipped = 0;
	}

	/**
	 * Advance by one tick.
	 * @param {number} tick Tick number used to seed randomness.
	 * @param {number} anim_index
	 * @param {number} time_ms
	 * @param {object} clock
	 * @param {Float32Array} bone_matrices
	 */
	step(tick, anim_index, time_ms, clock, bone_matrices) {
		const def = this.def;
		const data = this.data;

		const m = this.bone_valid && (this.bone + 1) * 16 <= bone_matrices.length ? bone_matrices.subarray(this.bone * 16, this.bone * 16 + 16) : (clock.root ?? IDENTITY);
		this.matrix = m;
		// size follows the bone only when asked to, and then by the square root of its scale
		const model_scale = clock.model_scale ?? 1;
		const bone_scale = (Math.hypot(m[0], m[1], m[2]) || 1) / model_scale;
		this.emitter_scale = model_scale * (this.inherit_bone_scale ? Math.sqrt(bone_scale) : 1);

		// gravity in model space (Y up)
		let gx = 0, gy = 0, gz = 0;
		const gravity = sample_track(def.gravity, anim_index, time_ms, clock, 0);
		if (def.compressedGravity) {
			const raw = gravity >>> 0;
			const x = (raw << 24) >> 24;
			const y = (raw << 16) >> 24;
			const z = (raw >> 16);

			let dx = x / 128, dy = y / 128;
			let dz = Math.sqrt(Math.max(0, 1 - (dx * dx + dy * dy)));
			let mag = z * COMPRESSED_GRAVITY_SCALE;
			if (mag < 0) {
				dz = -dz;
				mag = -mag;
			}

			// the decoded vector is the acceleration itself; WoW (x, y, z) -> (x, z, -y)
			gx = dx * mag;
			gy = dz * mag;
			gz = -dy * mag;
		} else {
			gy = -gravity;
		}

		const drag = def.drag;

		// age and move
		let n = this.count;
		for (let i = 0; i < n;) {
			const o = i * P_STRIDE;
			const age = data[o + P_AGE] + TICK;

			if (age >= data[o + P_LIFE]) {
				n--;
				if (i !== n)
					data.copyWithin(o, n * P_STRIDE, n * P_STRIDE + P_STRIDE);

				continue;
			}

			data[o + P_AGE] = age;

			const vx = data[o + P_VX] + gx * TICK;
			const vy = data[o + P_VY] + gy * TICK;
			const vz = data[o + P_VZ] + gz * TICK;

			data[o + P_VX] = vx;
			data[o + P_VY] = vy;
			data[o + P_VZ] = vz;

			// drag: speed falls off as exp(-drag * age)
			const k = drag !== 0 ? Math.exp(-drag * age) * TICK : TICK;
			data[o + P_PX] += vx * k;
			data[o + P_PY] += vy * k;
			data[o + P_PZ] += vz * k;
			i++;
		}

		this.count = n;

		// emit
		const enabled_track = def.enabled;
		let enabled = true;
		if (enabled_track && enabled_track.timestamps.length > 0)
			enabled = sample_track(enabled_track, anim_index, time_ms, clock, 1) !== 0;

		const life_base = sample_track(def.lifespan, anim_index, time_ms, clock, 0);
		this.active = enabled && this.supported && life_base > 0;

		if (!this.active) {
			this.spawn_acc = 0;
			return;
		}

		let rate = sample_track(def.emissionRate, anim_index, time_ms, clock, 0);
		if (def.emissionRateVary !== 0)
			rate += def.emissionRateVary * (make_rng(hash3(this.index + 1, tick, 0x7FFF))() * 2 - 1);

		if (rate <= 0)
			return;

		this.spawn_acc += rate * TICK;
		const spawn = Math.floor(this.spawn_acc);
		if (spawn <= 0)
			return;

		this.spawn_acc -= spawn;

		const speed_base = sample_track(def.emissionSpeed, anim_index, time_ms, clock, 0);
		const speed_var = sample_track(def.speedVariation, anim_index, time_ms, clock, 0);
		const vertical = sample_track(def.verticalRange, anim_index, time_ms, clock, 0);
		const horizontal = sample_track(def.horizontalRange, anim_index, time_ms, clock, 0);
		const length = sample_track(def.emissionAreaLength, anim_index, time_ms, clock, 0);
		const width = sample_track(def.emissionAreaWidth, anim_index, time_ms, clock, 0);
		const z_source = def.zSourceOverride ?? sample_track(def.zSource, anim_index, time_ms, clock, 0);

		for (let s = 0; s < spawn; s++) {
			if (this.count >= this.capacity) {
				this.skipped += spawn - s;
				break;
			}

			const rnd = make_rng(hash3(this.index + 1, tick, s));
			const r11 = () => rnd() * 2 - 1;

			// local position and direction in WoW axes
			let lx = 0, ly = 0, lz = 0, dx = 0, dy = 0, dz = 1;

			if (def.emitterType === 2) {
				const radius = length + (width - length) * rnd(); // length: minimum radius, width: maximum
				const polar = vertical * r11();
				const azimuth = horizontal * r11();
				const cp = Math.cos(polar);

				dx = cp * Math.cos(azimuth);
				dy = cp * Math.sin(azimuth);
				dz = Math.sin(polar);

				lx = dx * radius;
				ly = dy * radius;
				lz = dz * radius;

				if (z_source > 0.001) {
					const ox = lx, oy = ly, oz = lz - z_source;
					const len = Math.hypot(ox, oy, oz) || 1;
					dx = ox / len; dy = oy / len; dz = oz / len;
				} else if ((def.flags & PARTICLE_FLAGS.HEMISPHERE_UP) !== 0) {
					dx = 0; dy = 0; dz = 1;
				}
			} else {
				if (def.emitterType === 3 && def.splinePoints.length > 1) {
					// approximation: a point on the poly-line through the spline points
					const points = def.splinePoints;
					const f = rnd() * (points.length - 1);
					const i0 = Math.min(points.length - 2, Math.floor(f));
					const ff = f - i0;
					const a = points[i0], b = points[i0 + 1];
					lx = a[0] + (b[0] - a[0]) * ff;
					ly = a[1] + (b[1] - a[1]) * ff;
					lz = a[2] + (b[2] - a[2]) * ff;
				} else {
					lx = r11() * length * 0.5;
					ly = r11() * width * 0.5;
				}

				if (z_source > 0.001) {
					const ox = lx, oy = ly, oz = lz - z_source;
					const len = Math.hypot(ox, oy, oz) || 1;
					dx = ox / len; dy = oy / len; dz = oz / len;
				} else {
					const polar = vertical * r11();
					const azimuth = horizontal * r11();
					const sp = Math.sin(polar);
					dx = Math.cos(azimuth) * sp;
					dy = Math.sin(azimuth) * sp;
					dz = Math.cos(polar);
				}
			}

			const speed = speed_base * (1 + speed_var * r11());

			// to model space (Y up), still relative to the bone
			const px = def.position[0] + lx;
			const py = def.position[2] + lz;
			const pz = -(def.position[1] + ly);
			const vx = dx * speed;
			const vy = dz * speed;
			const vz = -dy * speed;

			const o = this.count * P_STRIDE;
			if (this.bone_local) {
				data[o + P_PX] = px; data[o + P_PY] = py; data[o + P_PZ] = pz;
				data[o + P_VX] = vx; data[o + P_VY] = vy; data[o + P_VZ] = vz;
			} else {
				data[o + P_PX] = m[0] * px + m[4] * py + m[8] * pz + m[12];
				data[o + P_PY] = m[1] * px + m[5] * py + m[9] * pz + m[13];
				data[o + P_PZ] = m[2] * px + m[6] * py + m[10] * pz + m[14];
				data[o + P_VX] = m[0] * vx + m[4] * vy + m[8] * vz;
				data[o + P_VY] = m[1] * vx + m[5] * vy + m[9] * vz;
				data[o + P_VZ] = m[2] * vx + m[6] * vy + m[10] * vz;
			}

			data[o + P_OX] = data[o + P_PX];
			data[o + P_OY] = data[o + P_PY];
			data[o + P_OZ] = data[o + P_PZ];

			// spread the births over the tick so fast emitters do not pulse
			data[o + P_AGE] = (TICK * s) / spawn;
			data[o + P_LIFE] = Math.max(TICK, life_base + def.lifespanVary * r11());

			const sv = r11();
			data[o + P_SX] = Math.max(0, 1 + def.scaleVary[0] * sv);
			data[o + P_SY] = (def.flags & PARTICLE_FLAGS.UNSCALED_SIZE_VARIATION) !== 0 ? Math.max(0, 1 + def.scaleVary[1] * r11()) : data[o + P_SX];
			data[o + P_SPIN0] = def.baseSpin + def.baseSpinVary * r11();
			data[o + P_SPINRATE] = def.spin + def.spinVary * r11();
			if ((def.flags & PARTICLE_FLAGS.NEGATE_SPIN_RANDOM) !== 0 && rnd() < 0.5)
				data[o + P_SPINRATE] = -data[o + P_SPINRATE];
			data[o + P_CELL] = this.random_cell ? Math.floor(rnd() * this.cells) : 0;

			if (def.multiTexture) {
				const mid = def.multiTextureParam0, range = def.multiTextureParam1;
				data[o + P_T1U] = rnd(); data[o + P_T1V] = rnd();
				data[o + P_T2U] = rnd(); data[o + P_T2V] = rnd();
				data[o + P_T1DU] = mid[0][0] + range[0][0] * r11(); data[o + P_T1DV] = mid[0][1] + range[0][1] * r11();
				data[o + P_T2DU] = mid[1][0] + range[1][0] * r11(); data[o + P_T2DV] = mid[1][1] + range[1][1] * r11();
			}

			this.count++;
		}
	}

	/**
	 * Write the quads for the current state.
	 * @param {Float32Array} out Vertex data, VERTEX_FLOATS per vertex, 4 vertices per quad.
	 * @param {number} offset Float offset to start writing at.
	 * @param {object} view { right, up, forward } camera axes in model space.
	 * @param {Array|null} replacement Colour replacement: three [r, g, b] (0..1) for start, mid, end.
	 * @returns {number} Number of quads written.
	 */
	build(out, offset, view, replacement) {
		const def = this.def;
		const data = this.data;
		const n = this.count;
		if (n === 0)
			return 0;

		const m = this.matrix;
		const color = this._color, scale = this._scale;
		const cols = this.cols, rows = this.rows, cells = this.cells;
		const rx = view.right[0], ry = view.right[1], rz = view.right[2];
		const ux = view.up[0], uy = view.up[1], uz = view.up[2];
		const fx = view.forward[0], fy = view.forward[1], fz = view.forward[2];

		// draw order: far to near for alpha blending
		let order = null;
		if (def.blendingType === 2 && n > 1) {
			if (this._order === null || this._order.length < n)
				this._order = new Uint32Array(this.capacity);

			order = this._order.subarray(0, n);
			for (let i = 0; i < n; i++)
				order[i] = i;

			const depth = (i) => {
				const o = i * P_STRIDE;
				return data[o + P_PX] * fx + data[o + P_PY] * fy + data[o + P_PZ] * fz;
			};

			order.sort((a, b) => depth(b) - depth(a));
		}

		// non-billboard particles lie in the emitter's XY plane (WoW axes)
		let ax = rx, ay = ry, az = rz, bx = ux, by = uy, bz = uz;
		if (this.xy_quad) {
			ax = m[0]; ay = m[1]; az = m[2];
			bx = -m[8]; by = -m[9]; bz = -m[10];
			const la = Math.hypot(ax, ay, az) || 1, lb = Math.hypot(bx, by, bz) || 1;
			ax /= la; ay /= la; az /= la;
			bx /= lb; by /= lb; bz /= lb;
		}

		const emitter_scale = this.emitter_scale;
		const drag = def.drag;
		let quads = 0;
		let w = offset;

		// layer uvs of the quad corner being written (multi-texture emitters)
		const multi = def.multiTexture;
		const s1 = def.multiTextureParamX[0] || 1, s2 = def.multiTextureParamX[1] || 1;
		let o1u = 0, o1v = 0, o2u = 0, o2v = 0;

		// cu, cv: corner of the whole quad (0 or 1), used by the scrolling layers
		const put = (x, y, z, u, v, a, cu, cv) => {
			out[w++] = x; out[w++] = y; out[w++] = z;
			out[w++] = u; out[w++] = v;
			out[w++] = color[0]; out[w++] = color[1]; out[w++] = color[2]; out[w++] = a;
			out[w++] = cu * s1 + o1u; out[w++] = cv * s1 + o1v;
			out[w++] = cu * s2 + o2u; out[w++] = cv * s2 + o2v;
		};

		for (let k = 0; k < n; k++) {
			const o = (order !== null ? order[k] : k) * P_STRIDE;
			const life = data[o + P_LIFE];
			const age = data[o + P_AGE];
			const t = life > 0 ? Math.min(1, age / life) : 0;

			if (replacement) {
				const mid = def.colorTrack.times.length > 2 ? def.colorTrack.times[1] : 0.5;
				const a = t < mid ? replacement[0] : replacement[1];
				const b = t < mid ? replacement[1] : replacement[2];
				const f = t < mid ? (mid > 0 ? t / mid : 0) : (mid < 1 ? (t - mid) / (1 - mid) : 0);
				color[0] = a[0] + (b[0] - a[0]) * f;
				color[1] = a[1] + (b[1] - a[1]) * f;
				color[2] = a[2] + (b[2] - a[2]) * f;
			} else {
				sample_part_vec(def.colorTrack, t, color, 3, 255);
				color[0] /= 255; color[1] /= 255; color[2] /= 255;
			}

			color[0] *= def.colorMult; color[1] *= def.colorMult; color[2] *= def.colorMult;
			const alpha = sample_part_scalar(def.alphaTrack, t, 1) * def.alphaMult;

			sample_part_vec(def.scaleTrack, t, scale, 2, 1);
			// the scale track gives the half-extent of the quad (checked against the
			// Varian's Blade orb, which fills the hole in the hilt at mid life)
			const sx = scale[0] * data[o + P_SX] * emitter_scale;
			const sy = scale[1] * data[o + P_SY] * emitter_scale;

			if (multi) {
				o1u = data[o + P_T1U] + data[o + P_T1DU] * age; o1v = data[o + P_T1V] + data[o + P_T1DV] * age;
				o2u = data[o + P_T2U] + data[o + P_T2DU] * age; o2v = data[o + P_T2V] + data[o + P_T2DV] * age;
			}

			let px = data[o + P_PX], py = data[o + P_PY], pz = data[o + P_PZ];
			let vx = data[o + P_VX], vy = data[o + P_VY], vz = data[o + P_VZ];
			if (this.bone_local) {
				const x = px, y = py, z = pz;
				px = m[0] * x + m[4] * y + m[8] * z + m[12];
				py = m[1] * x + m[5] * y + m[9] * z + m[13];
				pz = m[2] * x + m[6] * y + m[10] * z + m[14];
				const a = vx, b = vy, c = vz;
				vx = m[0] * a + m[4] * b + m[8] * c;
				vy = m[1] * a + m[5] * b + m[9] * c;
				vz = m[2] * a + m[6] * b + m[10] * c;
			}

			if (this.draw_head) {
				const cell = (sample_part_step(def.headCellTrack, t) + data[o + P_CELL]) % cells;
				const u0 = (cell % cols) / cols, v0 = Math.floor(cell / cols) / rows;
				const u1 = u0 + 1 / cols, v1 = v0 + 1 / rows;

				let hx, hy, hz, kx, ky, kz;
				let oriented = false;

				if (this.velocity_orient) {
					// long axis along the velocity as seen on screen
					const d = vx * fx + vy * fy + vz * fz;
					let qx = vx - fx * d, qy = vy - fy * d, qz = vz - fz * d;
					const ql = Math.hypot(qx, qy, qz);
					if (ql > 1e-5) {
						qx /= ql; qy /= ql; qz /= ql;
						hx = qx * sx; hy = qy * sx; hz = qz * sx;
						// perpendicular in the screen plane
						kx = (fy * qz - fz * qy) * sy; ky = (fz * qx - fx * qz) * sy; kz = (fx * qy - fy * qx) * sy;
						oriented = true;
					}
				}

				if (!oriented) {
					const angle = data[o + P_SPIN0] + data[o + P_SPINRATE] * age;
					const ca = Math.cos(angle), sa = Math.sin(angle);

					// rotated half-axes
					hx = (ax * ca + bx * sa) * sx; hy = (ay * ca + by * sa) * sx; hz = (az * ca + bz * sa) * sx;
					kx = (bx * ca - ax * sa) * sy; ky = (by * ca - ay * sa) * sy; kz = (bz * ca - az * sa) * sy;
				}

				// the image runs right to left across the quad: checked against Wowhead's viewer, where the
				// flame of Varian's Blade has its tall wisp on the other side than with u running left to right
				const ua = u1, ub = u0;
				put(px - hx - kx, py - hy - ky, pz - hz - kz, ua, v1, alpha, 0, 1);
				put(px + hx - kx, py + hy - ky, pz + hz - kz, ub, v1, alpha, 1, 1);
				put(px + hx + kx, py + hy + ky, pz + hz + kz, ub, v0, alpha, 1, 0);
				put(px - hx + kx, py - hy + ky, pz - hz + kz, ua, v0, alpha, 0, 0);
				quads++;
			}

			if (this.draw_tail) {
				const cell = (sample_part_step(def.tailCellTrack, t) + data[o + P_CELL]) % cells;
				const u0 = (cell % cols) / cols, v0 = Math.floor(cell / cols) / rows;
				const u1 = u0 + 1 / cols, v1 = v0 + 1 / rows;

				// from the particle back along its path
				const fall = drag !== 0 ? Math.exp(-drag * age) : 1;
				const reach = (this.clamp_tail ? Math.min(age, def.tailLength) : def.tailLength) * fall;
				const tx = -vx * reach, ty = -vy * reach, tz = -vz * reach;

				// width axis: perpendicular to the tail, in the screen plane
				let wx = ty * fz - tz * fy, wy = tz * fx - tx * fz, wz = tx * fy - ty * fx;
				const wl = Math.hypot(wx, wy, wz);
				if (wl > 1e-6) {
					wx = (wx / wl) * sx; wy = (wy / wl) * sx; wz = (wz / wl) * sx;

					put(px - wx, py - wy, pz - wz, u0, v0, alpha, 0, 0);
					put(px + wx, py + wy, pz + wz, u1, v0, alpha, 1, 0);
					put(px + tx + wx, py + ty + wy, pz + tz + wz, u1, v1, alpha, 1, 1);
					put(px + tx - wx, py + ty - wy, pz + tz - wz, u0, v1, alpha, 0, 1);
					quads++;
				}
			}
		}

		return quads;
	}
}

class RibbonEmitter {
	constructor(def, bone_count) {
		this.def = def;
		this.index = def.index;
		this.bone = def.bone;
		this.bone_valid = def.bone < bone_count;

		this.rows = Math.max(1, def.textureRows);
		this.cols = Math.max(1, def.textureCols);

		const rate = def.edgesPerSecond > 0 ? def.edgesPerSecond : 30;
		const life = def.edgeLifetime > 0 ? def.edgeLifetime : 0.5;
		this.rate = rate;
		this.life = life;

		this.capacity = Math.max(4, Math.min(MAX_RIBBON_EDGES, Math.ceil(rate * life) + 3));
		// per edge: centre (3), up (3), age, fall speed
		this.data = new Float32Array(this.capacity * R_STRIDE);
		this.count = 0;
		this.spawn_acc = 0;
		this.active = false;

		this.color = [1, 1, 1];
		this.alpha = 1;
		this.above = 0;
		this.below = 0;
		this.slot = 0;
	}

	reset() {
		this.count = 0;
		this.spawn_acc = 0;
	}

	step(tick, anim_index, time_ms, clock, bone_matrices) {
		const def = this.def;
		const data = this.data;

		const m = this.bone_valid && (this.bone + 1) * 16 <= bone_matrices.length ? bone_matrices.subarray(this.bone * 16, this.bone * 16 + 16) : (clock.root ?? IDENTITY);

		this.color = sample_track(def.color, anim_index, time_ms, clock, [1, 1, 1]);
		this.alpha = sample_track(def.alpha, anim_index, time_ms, clock, 1);
		this.above = sample_track(def.heightAbove, anim_index, time_ms, clock, 0);
		this.below = sample_track(def.heightBelow, anim_index, time_ms, clock, 0);
		this.slot = sample_track(def.texSlot, anim_index, time_ms, clock, 0);

		let visible = true;
		if (def.visibility && def.visibility.timestamps.length > 0)
			visible = sample_track(def.visibility, anim_index, time_ms, clock, 1) !== 0;

		this.active = visible;

		// current emitter position and up axis (WoW +Z) in model space
		const lx = def.position[0], ly = def.position[2], lz = -def.position[1];
		const cx = m[0] * lx + m[4] * ly + m[8] * lz + m[12];
		const cy = m[1] * lx + m[5] * ly + m[9] * lz + m[13];
		const cz = m[2] * lx + m[6] * ly + m[10] * lz + m[14];

		let ux = m[4], uy = m[5], uz = m[6];
		const ul = Math.hypot(ux, uy, uz) || 1;
		ux /= ul; uy /= ul; uz /= ul;

		// age edges (index 0 is the newest) and drop the expired ones from the end
		let n = this.count;
		for (let i = 0; i < n; i++) {
			const o = i * R_STRIDE;
			data[o + 6] += TICK;

			if (def.gravity !== 0) {
				data[o + 7] -= def.gravity * TICK;
				data[o + 1] += data[o + 7] * TICK;
			}
		}

		while (n > 0 && data[(n - 1) * R_STRIDE + 6] > this.life)
			n--;

		this.count = n;

		if (!visible) {
			this.spawn_acc = 0;
			return;
		}

		const push = (age) => {
			if (this.count >= this.capacity)
				this.count = this.capacity - 1;

			data.copyWithin(R_STRIDE, 0, this.count * R_STRIDE);
			data[0] = cx; data[1] = cy; data[2] = cz;
			data[3] = ux; data[4] = uy; data[5] = uz;
			data[6] = age; data[7] = 0;
			this.count++;
		};

		if (this.count === 0) {
			push(0);
			push(0);
			this.spawn_acc = 0;
			return;
		}

		// the newest edge rides on the emitter until the next one is due
		data[0] = cx; data[1] = cy; data[2] = cz;
		data[3] = ux; data[4] = uy; data[5] = uz;
		data[6] = 0; data[7] = 0;

		this.spawn_acc += this.rate * TICK;
		while (this.spawn_acc >= 1) {
			this.spawn_acc -= 1;
			push(0);
		}
	}

	/**
	 * @returns {number} Number of quads written.
	 */
	build(out, offset) {
		const n = this.count;
		if (n < 2)
			return 0;

		const data = this.data;
		const cols = this.cols, rows = this.rows;
		const slot = Math.max(0, Math.floor(this.slot)) % (cols * rows);
		const u_base = (slot % cols) / cols, v0 = Math.floor(slot / cols) / rows;
		const u_span = 1 / cols, v1 = v0 + 1 / rows;

		const c = this.color, alpha = this.alpha;
		let w = offset;

		const put = (i, top) => {
			const o = i * R_STRIDE;
			const h = top ? this.above : -this.below;
			out[w++] = data[o] + data[o + 3] * h;
			out[w++] = data[o + 1] + data[o + 4] * h;
			out[w++] = data[o + 2] + data[o + 5] * h;
			out[w++] = u_base + Math.min(1, data[o + 6] / this.life) * u_span;
			out[w++] = top ? v0 : v1;
			out[w++] = c[0]; out[w++] = c[1]; out[w++] = c[2]; out[w++] = alpha;
			out[w++] = 0; out[w++] = 0; out[w++] = 0; out[w++] = 0;
		};

		for (let i = 0; i < n - 1; i++) {
			put(i, false);
			put(i + 1, false);
			put(i + 1, true);
			put(i, true);
		}

		return n - 1;
	}
}

class M2EffectsRuntime {
	/**
	 * @param {object} effects Parsed effects (M2Loader.effects).
	 * @param {number} bone_count
	 * @param {Array<number>} global_loops
	 * @param {object} [options] { maxParticles }
	 */
	constructor(effects, bone_count, global_loops, options = {}) {
		this.effects = effects;
		this.max_particles = options.maxParticles ?? DEFAULT_MAX_PARTICLES;

		this.particles = effects.particles.map(def => new ParticleEmitter(def, bone_count, this.max_particles));
		this.ribbons = effects.ribbons.map(def => new RibbonEmitter(def, bone_count));

		// root: matrix used for emitters without a valid bone; model_scale: uniform scale inside the matrices
		this.clock = { global_ms: 0, global_loops: Array.from(global_loops ?? []), root: null, model_scale: 1 };
		this.tick = 0;
		this.acc = 0;

		this.max_life = 0;
		for (const p of this.particles)
			this.max_life = Math.max(this.max_life, p.max_life);

		for (const r of this.ribbons)
			this.max_life = Math.max(this.max_life, r.life);

		// colour replacement sets: [set][start|mid|end] = [r, g, b]
		this.replacement_colors = null;
	}

	get is_empty() {
		return this.particles.length === 0 && this.ribbons.length === 0;
	}

	reset() {
		this.acc = 0;
		for (const p of this.particles)
			p.reset();

		for (const r of this.ribbons)
			r.reset();
	}

	/**
	 * Run exactly one tick.
	 * @param {number} anim_index Sequence index used for track lookup.
	 * @param {number} time_ms Time inside that sequence.
	 * @param {Float32Array} bone_matrices
	 * @param {number} [seed_tick] Tick number for randomness; defaults to the running counter.
	 */
	step(anim_index, time_ms, bone_matrices, seed_tick) {
		const tick = seed_tick ?? this.tick;
		this.clock.global_ms += TICK_MS;

		for (const p of this.particles)
			p.step(tick, anim_index, time_ms, this.clock, bone_matrices);

		for (const r of this.ribbons)
			r.step(tick, anim_index, time_ms, this.clock, bone_matrices);

		this.tick++;
	}

	/**
	 * Number of whole ticks contained in `delta` seconds (carries the remainder).
	 */
	consume(delta) {
		this.acc += delta;
		const ticks = Math.floor(this.acc / TICK);
		this.acc -= ticks * TICK;
		return ticks;
	}

	get_replacement(def) {
		const idx = def.particleColorIndex;
		if (this.replacement_colors === null || idx < 11 || idx > 13)
			return null;

		return this.replacement_colors[idx - 11] ?? null;
	}

	get_stats() {
		const stats = {
			particleEmitters: this.particles.length,
			activeParticleEmitters: 0,
			liveParticles: 0,
			skippedParticles: 0,
			ribbonEmitters: this.ribbons.length,
			activeRibbonEmitters: 0,
			ribbonSegments: 0,
			unsupported: [],
			approximate: [],
			invalidBones: [],
			limited: []
		};

		for (const p of this.particles) {
			if (p.active)
				stats.activeParticleEmitters++;

			stats.liveParticles += p.count;
			stats.skippedParticles += p.skipped;

			if (!p.supported)
				stats.unsupported.push('particle ' + p.index + ' (emitter type ' + p.def.emitterType + ')');

			if (p.approximate)
				stats.approximate.push('particle ' + p.index + ' (spline emitter drawn along straight segments)');

			if (!p.bone_valid)
				stats.invalidBones.push('particle ' + p.index + ' (bone ' + p.bone + ')');

			if (p.wanted > p.capacity)
				stats.limited.push('particle ' + p.index + ' (needs ' + p.wanted + ', limit ' + p.capacity + ')');
		}

		for (const r of this.ribbons) {
			if (r.active)
				stats.activeRibbonEmitters++;

			stats.ribbonSegments += Math.max(0, r.count - 1);

			if (!r.bone_valid)
				stats.invalidBones.push('ribbon ' + r.index + ' (bone ' + r.bone + ')');
		}

		return stats;
	}
}

module.exports = {
	M2EffectsRuntime,
	ParticleEmitter,
	RibbonEmitter,
	TICK,
	VERTEX_FLOATS,
	sample_track,
	sample_part_scalar,
	sample_part_vec
};
