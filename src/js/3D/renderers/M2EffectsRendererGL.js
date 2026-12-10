/*!
	wow.export (https://github.com/Kruithne/wow.export)
	License: MIT

	Draws the particle and ribbon emitters of an M2 model. The simulation
	lives in effects/M2EffectsRuntime.js; this class owns the GL resources and
	keeps the simulation on the same clock as the model's animation.
 */

const core = require('../../core');
const Shaders = require('../Shaders');
const GLContext = require('../gl/GLContext');
const VertexArray = require('../gl/VertexArray');
const { M2EffectsRuntime, TICK, VERTEX_FLOATS } = require('../effects/M2EffectsRuntime');

const M2BLEND_TO_EGX = [
	GLContext.BlendMode.OPAQUE,
	GLContext.BlendMode.ALPHA_KEY,
	GLContext.BlendMode.ALPHA,
	GLContext.BlendMode.NO_ALPHA_ADD,
	GLContext.BlendMode.ADD,
	GLContext.BlendMode.MOD,
	GLContext.BlendMode.MOD2X,
	GLContext.BlendMode.BLEND_ADD
];

const VERTEX_BYTES = VERTEX_FLOATS * 4;

const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

// longest history rebuilt when the timeline is scrubbed (seconds)
const MAX_WARMUP = 6;

// ticks simulated per frame at most; beyond this the simulation drops time instead of stalling
const MAX_TICKS_PER_FRAME = 8;

const ADDITIVE_PARTICLE_GAIN = 1.25;

class EffectBatch {
	constructor(ctx, quads) {
		this.ctx = ctx;
		this.vao = new VertexArray(ctx);
		this.capacity = 0;
		this.vertices = null;
		this.grow(quads);
	}

	grow(quads) {
		const gl = this.ctx.gl;
		this.capacity = quads;
		this.vertices = new Float32Array(quads * 4 * VERTEX_FLOATS);

		this.vao.bind();
		this.vao.set_vertex_buffer(this.vertices, gl.DYNAMIC_DRAW);
		this.vao.set_attribute(0, 3, gl.FLOAT, false, VERTEX_BYTES, 0);
		this.vao.set_attribute(1, 2, gl.FLOAT, false, VERTEX_BYTES, 12);
		this.vao.set_attribute(2, 4, gl.FLOAT, false, VERTEX_BYTES, 20);
		this.vao.set_attribute(3, 2, gl.FLOAT, false, VERTEX_BYTES, 36);
		this.vao.set_attribute(4, 2, gl.FLOAT, false, VERTEX_BYTES, 44);

		const indices = new Uint16Array(quads * 6);
		for (let i = 0; i < quads; i++) {
			const v = i * 4, o = i * 6;
			indices[o] = v; indices[o + 1] = v + 1; indices[o + 2] = v + 2;
			indices[o + 3] = v; indices[o + 4] = v + 2; indices[o + 5] = v + 3;
		}

		this.vao.set_index_buffer(indices, gl.STATIC_DRAW);
	}

	upload(quads) {
		const gl = this.ctx.gl;
		gl.bindBuffer(gl.ARRAY_BUFFER, this.vao.vbo);
		gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.vertices, 0, quads * 4 * VERTEX_FLOATS);
	}

	dispose() {
		this.vao.dispose();
	}
}

class M2EffectsRendererGL {
	/**
	 * @param {M2RendererGL} owner
	 */
	constructor(owner) {
		this.owner = owner;
		this.ctx = owner.ctx;
		this.gl = owner.gl;

		const m2 = owner.m2;
		const bone_source = owner.skelLoader || m2;
		const bone_count = bone_source.bones?.length ?? 0;
		const loops = m2.globalLoops ?? [];

		this.runtime = new M2EffectsRuntime(m2.effects, bone_count, loops, {
			maxParticles: core.view.config.modelViewerMaxParticles ?? undefined
		});

		this.shader = Shaders.create_program(this.ctx, 'm2_effect');

		this.particle_batches = this.runtime.particles.map(p => new EffectBatch(this.ctx, p.capacity * 2));
		this.ribbon_batches = this.runtime.ribbons.map(r => new EffectBatch(this.ctx, r.capacity));

		this.missing_textures = new Set();
		this.last_anim_time = -1;
		this.last_anim = null;

		this._view = { right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, -1] };
		this._scene_bones = null;
		this._used_bones = null;
	}

	get is_empty() {
		return this.runtime.is_empty;
	}

	/**
	 * Bone matrices in scene space (model matrix * bone), for the bones that
	 * emitters use. Simulating in scene space lets world-space particles stay
	 * behind when the model moves, for example a weapon in a swinging hand.
	 */
	_bone_matrices() {
		const owner = this.owner;
		const model = owner.model_matrix;
		const src = owner.bone_matrices;

		if (this._used_bones === null) {
			const used = new Set();
			for (const p of this.runtime.particles) {
				if (p.bone_valid)
					used.add(p.bone);
			}

			for (const r of this.runtime.ribbons) {
				if (r.bone_valid)
					used.add(r.bone);
			}

			this._used_bones = Array.from(used);
		}

		const needed = src ? src.length : 16;
		if (this._scene_bones === null || this._scene_bones.length !== needed)
			this._scene_bones = new Float32Array(needed);

		const out = this._scene_bones;
		if (src) {
			for (const bone of this._used_bones) {
				const o = bone * 16;
				if (o + 16 > src.length)
					continue;

				for (let c = 0; c < 4; c++) {
					const b0 = src[o + c * 4], b1 = src[o + c * 4 + 1], b2 = src[o + c * 4 + 2], b3 = src[o + c * 4 + 3];
					out[o + c * 4] = model[0] * b0 + model[4] * b1 + model[8] * b2 + model[12] * b3;
					out[o + c * 4 + 1] = model[1] * b0 + model[5] * b1 + model[9] * b2 + model[13] * b3;
					out[o + c * 4 + 2] = model[2] * b0 + model[6] * b1 + model[10] * b2 + model[14] * b3;
					out[o + c * 4 + 3] = model[3] * b0 + model[7] * b1 + model[11] * b2 + model[15] * b3;
				}
			}
		}

		this.runtime.clock.root = model;
		this.runtime.clock.model_scale = Math.hypot(model[0], model[1], model[2]) || 1;
		return out;
	}

	_anim_index() {
		return this.owner.current_anim_index ?? 0;
	}

	/**
	 * Advance with the model. Called once per frame.
	 * @param {number} delta_time Seconds.
	 * @param {boolean} time_moved True when animation time advanced by delta_time (not paused).
	 */
	update(delta_time, time_moved) {
		if (this.is_empty)
			return;

		const owner = this.owner;
		const playing = owner.current_animation !== null;

		// animation switched: start clean
		if (owner.current_animation !== this.last_anim) {
			this.last_anim = owner.current_animation;
			this.runtime.reset();
			this.last_anim_time = owner.animation_time;
		}

		if (playing && !time_moved)
			return;

		let ticks = this.runtime.consume(delta_time);
		if (ticks > MAX_TICKS_PER_FRAME)
			ticks = MAX_TICKS_PER_FRAME;

		const bones = this._bone_matrices();
		const anim_index = this._anim_index();
		const time_ms = playing ? owner.animation_time * 1000 : 0;

		for (let i = 0; i < ticks; i++) {
			// ticks are numbered by animation time so a timestamp always sees the same random stream
			const seed_tick = playing ? Math.round(owner.animation_time / TICK) - (ticks - 1 - i) : undefined;
			this.runtime.step(anim_index, time_ms, bones, seed_tick);
		}

		this.last_anim_time = owner.animation_time;
	}

	/**
	 * Rebuild the state for the owner's current animation time, by replaying
	 * the seconds that lead up to it. Used when the timeline is scrubbed.
	 */
	rebuild() {
		if (this.is_empty)
			return;

		const owner = this.owner;
		if (owner.current_animation === null || !owner.bone_matrices)
			return;

		const duration = owner.get_animation_duration();
		const target = owner.animation_time;
		const warmup = Math.min(MAX_WARMUP, Math.max(this.runtime.max_life, TICK));
		const ticks = Math.ceil(warmup / TICK);
		const anim_index = this._anim_index();

		this.runtime.reset();

		const target_tick = Math.round(target / TICK);
		for (let i = ticks - 1; i >= 0; i--) {
			let t = target - (i * TICK);
			if (duration > 0)
				t = ((t % duration) + duration) % duration;
			else
				t = Math.max(0, t);

			owner.animation_time = t;
			owner._update_bone_matrices();
			this.runtime.step(anim_index, t * 1000, this._bone_matrices(), target_tick - i);
		}

		owner.animation_time = target;
		owner._update_bone_matrices();
		this.last_anim_time = target;
	}

	/**
	 * Blend state for an M2 blend value. Additive modes use (ONE, ONE) on all
	 * channels; the shader premultiplies (see m2_effect.fragment.shader).
	 */
	_apply_blend(blend) {
		const gl = this.gl;
		const ctx = this.ctx;

		if (blend === 3 || blend === 4) {
			ctx.set_blend(true);
			ctx.set_blend_func_separate(gl.ONE, gl.ONE, gl.ONE, gl.ONE);
		} else {
			ctx.apply_blend_mode(M2BLEND_TO_EGX[blend]);
		}
	}

	_bind_texture(index, unit) {
		const owner = this.owner;
		const texture = owner.textures.get(index);
		if (texture) {
			texture.bind(unit);
			return true;
		}

		this.missing_textures.add(index);
		owner.default_texture.bind(unit);
		return false;
	}

	/**
	 * @param {Float32Array} view_matrix
	 * @param {Float32Array} projection_matrix
	 */
	render(view_matrix, projection_matrix) {
		if (this.is_empty)
			return;

		const config = core.view.config;
		const show_all = config.modelViewerShowEffects !== false;
		const show_particles = show_all && config.modelViewerShowParticles !== false;
		const show_ribbons = show_all && config.modelViewerShowRibbons !== false;
		if (!show_particles && !show_ribbons)
			return;

		const gl = this.gl;
		const ctx = this.ctx;
		const shader = this.shader;
		const owner = this.owner;

		// effects are simulated in scene space, so the camera axes are the rows of the view rotation
		const mv = view_matrix;

		const view = this._view;
		const set_axis = (out, x, y, z) => {
			const l = Math.hypot(x, y, z) || 1;
			out[0] = x / l; out[1] = y / l; out[2] = z / l;
		};

		set_axis(view.right, mv[0], mv[4], mv[8]);
		set_axis(view.up, mv[1], mv[5], mv[9]);
		set_axis(view.forward, -mv[2], -mv[6], -mv[10]);

		shader.use();
		shader.set_uniform_mat4('u_view_matrix', false, view_matrix);
		shader.set_uniform_mat4('u_projection_matrix', false, projection_matrix);
		shader.set_uniform_mat4('u_model_matrix', false, IDENTITY_MAT4);
		shader.set_uniform_1i('u_texture1', 0);
		shader.set_uniform_1i('u_texture2', 1);
		shader.set_uniform_1i('u_texture3', 2);
		shader.set_uniform_1f('u_alpha_test', 0.501960814);

		ctx.set_cull_face(false);
		ctx.set_depth_test(true);

		const m2 = owner.m2;

		if (show_particles) {
			const emitters = this.runtime.particles;
			for (let i = 0; i < emitters.length; i++) {
				const emitter = emitters[i];
				if (emitter.count === 0)
					continue;

				const batch = this.particle_batches[i];
				const quads = emitter.build(batch.vertices, 0, view, this.runtime.get_replacement(emitter.def));
				if (quads === 0)
					continue;

				const def = emitter.def;
				const blend = def.blendingType <= 7 ? def.blendingType : 2;

				batch.vao.bind();
				batch.upload(quads);

				let texture_count = 0;
				for (let t = 0; t < def.textures.length && t < 3; t++) {
					this._bind_texture(def.textures[t], t);
					texture_count++;
				}

				shader.set_uniform_1i('u_texture_count', texture_count);
				shader.set_uniform_1i('u_blend_mode', blend);
				// additive particles are drawn brighter than their plain values: measured against Wowhead's
				// viewer on the orb of Varian's Blade (same hot-core area and average colour at 1.25)
				shader.set_uniform_1f('u_gain', ADDITIVE_PARTICLE_GAIN);

				// multi-texture emitters: layers are multiplied and scaled by 2 or 4, with two or three colour layers
				shader.set_uniform_1i('u_multi_texture', def.multiTexture ? 1 : 0);
				shader.set_uniform_1f('u_multi_scale', (def.flags & 0x20000000) !== 0 ? 4 : 2);
				shader.set_uniform_1i('u_multi_colors', (def.flags & 0x40000000) !== 0 ? 3 : 2);

				this._apply_blend(blend);
				// effects never occlude: only opaque and alpha-keyed emitters write depth
				ctx.set_depth_write(blend < 2);

				gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, batch.vao.ebo);
				gl.drawElements(gl.TRIANGLES, quads * 6, gl.UNSIGNED_SHORT, 0);
			}
		}

		if (show_ribbons) {
			const ribbons = this.runtime.ribbons;
			for (let i = 0; i < ribbons.length; i++) {
				const ribbon = ribbons[i];
				const batch = this.ribbon_batches[i];
				const quads = ribbon.build(batch.vertices, 0);
				if (quads === 0)
					continue;

				const def = ribbon.def;
				const material = m2.materials?.[def.materialIndices[0]];
				const blend = material && material.blendingMode <= 7 ? material.blendingMode : 4;

				batch.vao.bind();
				batch.upload(quads);

				const texture_index = def.textureIndices[0];
				if (texture_index !== undefined)
					this._bind_texture(texture_index, 0);
				else
					owner.default_texture.bind(0);

				shader.set_uniform_1i('u_texture_count', 1);
				shader.set_uniform_1i('u_multi_texture', 0);
				shader.set_uniform_1i('u_blend_mode', blend);
				shader.set_uniform_1f('u_gain', 1);

				this._apply_blend(blend);
				ctx.set_depth_write(blend < 2);

				gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, batch.vao.ebo);
				gl.drawElements(gl.TRIANGLES, quads * 6, gl.UNSIGNED_SHORT, 0);
			}
		}

		ctx.set_blend(false);
		ctx.set_depth_test(true);
		ctx.set_depth_write(true);
		ctx.set_cull_face(false);
	}

	/**
	 * Diagnostics for the UI and the log.
	 */
	get_stats() {
		const stats = this.runtime.get_stats();
		stats.missingTextures = Array.from(this.missing_textures);
		stats.parseIssues = this.owner.m2.effects.issues.slice();
		return stats;
	}

	dispose() {
		for (const batch of this.particle_batches)
			batch.dispose();

		for (const batch of this.ribbon_batches)
			batch.dispose();

		this.particle_batches = [];
		this.ribbon_batches = [];
	}
}

module.exports = M2EffectsRendererGL;
