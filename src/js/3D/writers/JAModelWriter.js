/*!
	wowexport (https://github.com/Kruithne/wow.export)
	License: MIT
 */

// Writers for the model formats of Jedi Academy (Quake 3 MD3, Ghoul2 GLM mesh, Ghoul2 GLA skeleton).
// Written from the published file layouts. All input is expected in game space already
// (x forward, y left, z up, game units).

const { build_lods } = require('./JAMeshLOD');

const MAX_QPATH = 64;
const MD3_XYZ_SCALE = 1 / 64;
const MAX_SURFACE_VERTS = 999; // the renderer batches at most 1000 vertices per surface
const MAX_BONE_REFS = 32; // bone references per Ghoul2 surface (5 bit indices)
const MAX_WEIGHTS = 4;

const G2SURFACEFLAG_ISBOLT = 0x1;
const G2SURFACEFLAG_OFF = 0x2;

const GLM_HEADER_SIZE = 4 + 4 + MAX_QPATH + MAX_QPATH + 4 * 7;
const GLM_SURFACE_HEADER_SIZE = 4 * 10;
const GLM_VERTEX_SIZE = 32;
const GLA_HEADER_SIZE = 4 + 4 + MAX_QPATH + 4 + 4 * 6;
const GLA_COMP_BONE_SIZE = 14;

/**
 * Growable little-endian byte writer.
 */
class ByteWriter {
	constructor(size = 1 << 16) {
		this.buf = Buffer.alloc(size);
		this.pos = 0;
	}

	_need(n) {
		if (this.pos + n <= this.buf.length)
			return;

		let size = this.buf.length * 2;
		while (size < this.pos + n)
			size *= 2;

		const next = Buffer.alloc(size);
		this.buf.copy(next, 0, 0, this.pos);
		this.buf = next;
	}

	i32(v) { this._need(4); this.buf.writeInt32LE(v | 0, this.pos); this.pos += 4; }
	u32(v) { this._need(4); this.buf.writeUInt32LE(v >>> 0, this.pos); this.pos += 4; }
	i16(v) { this._need(2); this.buf.writeInt16LE(v, this.pos); this.pos += 2; }
	u16(v) { this._need(2); this.buf.writeUInt16LE(v, this.pos); this.pos += 2; }
	u8(v) { this._need(1); this.buf.writeUInt8(v, this.pos); this.pos += 1; }
	f32(v) { this._need(4); this.buf.writeFloatLE(v, this.pos); this.pos += 4; }

	str(s, len) {
		const bytes = Buffer.from(s, 'latin1');
		if (bytes.length >= len)
			throw new Error('Name too long for the format (' + (len - 1) + ' characters at most): ' + s);

		this._need(len);
		this.buf.fill(0, this.pos, this.pos + len);
		bytes.copy(this.buf, this.pos);
		this.pos += len;
	}

	pad(align) {
		while (this.pos % align !== 0)
			this.u8(0);
	}

	set_i32(at, v) { this.buf.writeInt32LE(v | 0, at); }

	result() {
		return this.buf.subarray(0, this.pos);
	}
}

/**
 * Encode a unit normal the way MD3 stores it (two angles, 8 bit each).
 */
const encode_md3_normal = (x, y, z) => {
	// straight up and down have fixed codes
	if (x === 0 && y === 0)
		return z > 0 ? 0 : 128;

	const lng = Math.round(Math.acos(Math.max(-1, Math.min(1, z))) * 255 / (2 * Math.PI)) & 0xFF;
	const lat = Math.round(Math.atan2(y, x) * 255 / (2 * Math.PI)) & 0xFF;
	return (lat << 8) | lng;
};

/**
 * Cut a mesh into surfaces that respect the vertex limit and, for skinned
 * meshes, the bone reference limit. Triangles keep their order.
 * @param {object} mesh { positions, normals, uvs, indices, boneIndices?, boneWeights? }
 * @param {number} max_verts
 * @param {number} max_bones
 * @returns {object[]} meshes with the same fields
 */
const split_mesh = (mesh, max_verts = MAX_SURFACE_VERTS, max_bones = MAX_BONE_REFS) => {
	const { positions, normals, uvs, indices, boneIndices, boneWeights } = mesh;
	const out = [];
	const skinned = !!boneIndices;

	let remap = new Map();
	let bones = new Set();
	let tris = [];

	const flush = () => {
		if (tris.length === 0)
			return;

		const n = remap.size;
		const part = {
			positions: new Float32Array(n * 3),
			normals: new Float32Array(n * 3),
			uvs: new Float32Array(n * 2),
			indices: new Uint32Array(tris)
		};

		if (skinned) {
			part.boneIndices = new Uint16Array(n * MAX_WEIGHTS);
			part.boneWeights = new Float32Array(n * MAX_WEIGHTS);
		}

		for (const [src, dst] of remap) {
			for (let k = 0; k < 3; k++) {
				part.positions[dst * 3 + k] = positions[src * 3 + k];
				part.normals[dst * 3 + k] = normals[src * 3 + k];
			}

			part.uvs[dst * 2] = uvs[src * 2];
			part.uvs[dst * 2 + 1] = uvs[src * 2 + 1];
			if (mesh.uvs2) {
				part.uvs2 ??= new Float32Array(n * 2);
				part.uvs2[dst * 2] = mesh.uvs2[src * 2];
				part.uvs2[dst * 2 + 1] = mesh.uvs2[src * 2 + 1];
			}

			if (skinned) {
				for (let k = 0; k < MAX_WEIGHTS; k++) {
					part.boneIndices[dst * MAX_WEIGHTS + k] = boneIndices[src * MAX_WEIGHTS + k];
					part.boneWeights[dst * MAX_WEIGHTS + k] = boneWeights[src * MAX_WEIGHTS + k];
				}
			}
		}

		out.push(part);
		remap = new Map();
		bones = new Set();
		tris = [];
	};

	for (let t = 0; t + 2 < indices.length; t += 3) {
		const tri = [indices[t], indices[t + 1], indices[t + 2]];

		let new_verts = 0;
		const new_bones = new Set();
		for (const v of tri) {
			if (!remap.has(v))
				new_verts++;

			if (skinned) {
				for (let k = 0; k < MAX_WEIGHTS; k++) {
					if (boneWeights[v * MAX_WEIGHTS + k] > 0 && !bones.has(boneIndices[v * MAX_WEIGHTS + k]))
						new_bones.add(boneIndices[v * MAX_WEIGHTS + k]);
				}
			}
		}

		if (remap.size + new_verts > max_verts || bones.size + new_bones.size > max_bones)
			flush();

		for (const v of tri) {
			if (!remap.has(v))
				remap.set(v, remap.size);

			if (skinned) {
				for (let k = 0; k < MAX_WEIGHTS; k++) {
					if (boneWeights[v * MAX_WEIGHTS + k] > 0)
						bones.add(boneIndices[v * MAX_WEIGHTS + k]);
				}
			}

			tris.push(remap.get(v));
		}
	}

	flush();
	return out;
};

/**
 * Write a one-frame MD3.
 * @param {object} model { name, surfaces: [{ name, shader, positions, normals, uvs, indices }], tags: [{ name, origin: [3], axis: [9] }] }
 * @returns {Buffer}
 */
const write_md3 = (model) => {
	const w = new ByteWriter();
	const surfaces = model.surfaces;
	const tags = model.tags ?? [];

	const mins = [Infinity, Infinity, Infinity];
	const maxs = [-Infinity, -Infinity, -Infinity];
	for (const s of surfaces) {
		if (s.positions.length / 3 > MAX_SURFACE_VERTS + 1)
			throw new Error('MD3 surface ' + s.name + ' has more than 1000 vertices');

		for (let i = 0; i < s.positions.length; i++) {
			const v = s.positions[i];
			if (Math.abs(v) > 32767 * MD3_XYZ_SCALE)
				throw new Error('Model is too big for an MD3 (more than 512 units from its origin)');

			const k = i % 3;
			mins[k] = Math.min(mins[k], v);
			maxs[k] = Math.max(maxs[k], v);
		}
	}

	if (surfaces.length === 0 || mins[0] === Infinity) {
		mins.fill(0);
		maxs.fill(0);
	}

	w.buf.write('IDP3', 0, 'latin1');
	w.pos = 4;
	w.i32(15);
	w.str(model.name, MAX_QPATH);
	w.i32(0); // flags
	w.i32(1); // frames
	w.i32(tags.length);
	w.i32(surfaces.length);
	w.i32(0); // skins
	const ofs_table = w.pos;
	w.i32(0); w.i32(0); w.i32(0); w.i32(0); // ofsFrames, ofsTags, ofsSurfaces, ofsEnd

	// frame
	w.set_i32(ofs_table, w.pos);
	for (const v of mins) w.f32(v);
	for (const v of maxs) w.f32(v);
	w.f32(0); w.f32(0); w.f32(0);
	w.f32(Math.hypot(Math.max(-mins[0], maxs[0]), Math.max(-mins[1], maxs[1]), Math.max(-mins[2], maxs[2])));
	w.str('frame0', 16);

	// tags
	w.set_i32(ofs_table + 4, w.pos);
	for (const tag of tags) {
		w.str(tag.name, MAX_QPATH);
		for (const v of tag.origin) w.f32(v);
		for (const v of tag.axis) w.f32(v);
	}

	// surfaces
	w.set_i32(ofs_table + 8, w.pos);
	for (const s of surfaces) {
		const start = w.pos;
		const num_verts = s.positions.length / 3;
		const num_tris = s.indices.length / 3;

		w._need(4);
		w.buf.write('IDP3', start, 'latin1');
		w.pos += 4;
		w.str(s.name, MAX_QPATH);
		w.i32(0); // flags
		w.i32(1); // frames
		w.i32(1); // shaders
		w.i32(num_verts);
		w.i32(num_tris);
		const ofs = w.pos;
		w.i32(0); w.i32(0); w.i32(0); w.i32(0); w.i32(0); // triangles, shaders, st, xyz, end

		w.set_i32(ofs + 4, w.pos - start);
		w.str(s.shader, MAX_QPATH);
		w.i32(0);

		w.set_i32(ofs, w.pos - start);
		for (let i = 0; i < s.indices.length; i++)
			w.i32(s.indices[i]);

		w.set_i32(ofs + 8, w.pos - start);
		for (let i = 0; i < s.uvs.length; i++)
			w.f32(s.uvs[i]);

		w.set_i32(ofs + 12, w.pos - start);
		for (let i = 0; i < num_verts; i++) {
			w.i16(Math.round(s.positions[i * 3] / MD3_XYZ_SCALE));
			w.i16(Math.round(s.positions[i * 3 + 1] / MD3_XYZ_SCALE));
			w.i16(Math.round(s.positions[i * 3 + 2] / MD3_XYZ_SCALE));
			w.u16(encode_md3_normal(s.normals[i * 3], s.normals[i * 3 + 1], s.normals[i * 3 + 2]));
		}

		w.set_i32(ofs + 16, w.pos - start);
	}

	w.set_i32(ofs_table + 12, w.pos);
	return w.result();
};

/**
 * Pack the weights of one vertex.
 * @param {number[]} refs indices into the surface's bone references, strongest first
 * @param {number[]} weights matching weights, summing to 1
 * @returns {{ packed: number, bytes: number[] }}
 */
const encode_weights = (refs, weights) => {
	const n = refs.length;
	let packed = ((n - 1) & 3) << 30;
	const bytes = [0, 0, 0, 0];

	for (let i = 0; i < n; i++) {
		packed |= (refs[i] & 31) << (5 * i);

		// the last weight is what is left over, so it is not stored
		if (i < n - 1) {
			const q = Math.max(0, Math.min(1023, Math.round(weights[i] * 1023)));
			bytes[i] = q & 0xFF;
			packed |= ((q >> 8) & 3) << (20 + 2 * i);
		}
	}

	return { packed: packed >>> 0, bytes };
};

/**
 * Write a Ghoul2 mesh (.glm).
 * @param {object} model
 * @param {string} model.name path of the file, with extension
 * @param {string} model.animName path of the skeleton, without extension ("*default" for a one-bone model)
 * @param {number} model.numBones bones in that skeleton
 * @param {object[]} model.surfaces { name, shader, flags?, positions, normals, uvs, indices,
 *   boneIndices? (4 skeleton bone indices per vertex), boneWeights? (4 per vertex), bone? (single bone for rigid surfaces) }
 *   Each surface must already respect the vertex and bone reference limits (split_mesh).
 * @param {number[]} [model.lodRatios] share of the triangles at each detail level (default 1, 0.5, 0.25: the game
 *   draws the lower ones from afar); [1] writes the mesh once
 * @param {object[][]} [model.lods] the surfaces of every detail level, made by the caller (same surfaces, same order)
 * @returns {Buffer}
 */
const write_glm = (model) => {
	const w = new ByteWriter();
	const surfaces = model.surfaces;
	const lods = model.lods ?? build_lods(surfaces, model.lodRatios);
	const num_lods = lods.length;

	if (surfaces.length === 0)
		throw new Error('A Ghoul2 mesh needs at least one surface');

	w.buf.write('2LGM', 0, 'latin1');
	w.pos = 4;
	w.i32(6);
	w.str(model.name, MAX_QPATH);
	w.str(model.animName, MAX_QPATH);
	w.i32(0); // animIndex
	w.i32(model.numBones);
	w.i32(num_lods);
	const ofs_lods = w.pos; w.i32(0);
	w.i32(surfaces.length);
	const ofs_hier = w.pos; w.i32(0);
	const ofs_end = w.pos; w.i32(0);

	// hierarchy: the first surface is the root, every other one its child
	const table = w.pos;
	for (let i = 0; i < surfaces.length; i++)
		w.i32(0);

	w.set_i32(ofs_hier, w.pos);
	for (let i = 0; i < surfaces.length; i++) {
		const s = surfaces[i];
		w.set_i32(table + i * 4, w.pos - table);
		w.str(s.name, MAX_QPATH);
		w.u32(s.flags ?? 0);
		w.str(s.shader ?? '[nomaterial]', MAX_QPATH);
		w.i32(0); // shaderIndex
		w.i32(i === 0 ? -1 : 0);
		if (i === 0) {
			w.i32(surfaces.length - 1);
			for (let c = 1; c < surfaces.length; c++)
				w.i32(c);
		} else {
			w.i32(0);
		}
	}

	w.set_i32(ofs_lods, w.pos);
	for (let l = 0; l < num_lods; l++) {
		const lod_start = w.pos;
		w.i32(0); // ofsEnd
		const lod_table = w.pos;
		for (let i = 0; i < surfaces.length; i++)
			w.i32(0);

		for (let i = 0; i < surfaces.length; i++) {
			const s = lods[l][i];
			const start = w.pos;
			const num_verts = s.positions.length / 3;
			const num_tris = s.indices.length / 3;
			if (num_verts > MAX_SURFACE_VERTS + 1)
				throw new Error('Ghoul2 surface ' + s.name + ' has more than 1000 vertices');

			// bone references of this surface
			const refs = [];
			const ref_of = new Map();
			const ref = (bone) => {
				let r = ref_of.get(bone);
				if (r === undefined) {
					r = refs.length;
					refs.push(bone);
					ref_of.set(bone, r);
				}

				return r;
			};

			const vert_weights = new Array(num_verts);
			for (let v = 0; v < num_verts; v++) {
				let pairs = [];
				if (s.boneIndices) {
					for (let k = 0; k < MAX_WEIGHTS; k++) {
						const wt = s.boneWeights[v * MAX_WEIGHTS + k];
						if (wt > 0)
							pairs.push([s.boneIndices[v * MAX_WEIGHTS + k], wt]);
					}
				}

				if (pairs.length === 0)
					pairs = [[s.bone ?? 0, 1]];

				pairs.sort((a, b) => b[1] - a[1]);
				const total = pairs.reduce((sum, p) => sum + p[1], 0);
				vert_weights[v] = encode_weights(pairs.map(p => ref(p[0])), pairs.map(p => p[1] / total));
			}

			if (refs.length > MAX_BONE_REFS)
				throw new Error('Ghoul2 surface ' + s.name + ' uses more than ' + MAX_BONE_REFS + ' bones');

			w.set_i32(lod_table + i * 4, start - lod_table);
			w.i32(0); // ident
			w.i32(i);
			w.i32(-start); // back to the file header
			w.i32(num_verts);
			const o_verts = w.pos; w.i32(0);
			w.i32(num_tris);
			const o_tris = w.pos; w.i32(0);
			w.i32(refs.length);
			const o_refs = w.pos; w.i32(0);
			const o_end = w.pos; w.i32(0);

			w.set_i32(o_tris, w.pos - start);
			for (let k = 0; k < s.indices.length; k++)
				w.i32(s.indices[k]);

			// vertices, directly followed by their texture coordinates
			w.set_i32(o_verts, w.pos - start);
			for (let v = 0; v < num_verts; v++) {
				w.f32(s.normals[v * 3]); w.f32(s.normals[v * 3 + 1]); w.f32(s.normals[v * 3 + 2]);
				w.f32(s.positions[v * 3]); w.f32(s.positions[v * 3 + 1]); w.f32(s.positions[v * 3 + 2]);
				w.u32(vert_weights[v].packed);
				for (const b of vert_weights[v].bytes)
					w.u8(b);
			}

			for (let k = 0; k < num_verts * 2; k++)
				w.f32(s.uvs[k]);

			w.set_i32(o_refs, w.pos - start);
			for (const r of refs)
				w.i32(r);

			w.set_i32(o_end, w.pos - start);
		}

		w.set_i32(lod_start, w.pos - lod_start);
	}

	w.set_i32(ofs_end, w.pos);
	return w.result();
};

/**
 * Turn a 3x3 rotation (row-major inside a 12 float 3x4 matrix) into a quaternion [w, x, y, z].
 */
const quat_from_3x4 = (m, o) => {
	const m00 = m[o], m01 = m[o + 1], m02 = m[o + 2];
	const m10 = m[o + 4], m11 = m[o + 5], m12 = m[o + 6];
	const m20 = m[o + 8], m21 = m[o + 9], m22 = m[o + 10];
	const trace = m00 + m11 + m22;
	let w, x, y, z;

	if (trace > 0) {
		const s = Math.sqrt(trace + 1) * 2;
		w = 0.25 * s;
		x = (m21 - m12) / s;
		y = (m02 - m20) / s;
		z = (m10 - m01) / s;
	} else if (m00 > m11 && m00 > m22) {
		const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
		w = (m21 - m12) / s;
		x = 0.25 * s;
		y = (m01 + m10) / s;
		z = (m02 + m20) / s;
	} else if (m11 > m22) {
		const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
		w = (m02 - m20) / s;
		x = (m01 + m10) / s;
		y = 0.25 * s;
		z = (m12 + m21) / s;
	} else {
		const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
		w = (m10 - m01) / s;
		x = (m02 + m20) / s;
		y = (m12 + m21) / s;
		z = 0.25 * s;
	}

	const len = Math.hypot(w, x, y, z) || 1;
	return [w / len, x / len, y / len, z / len];
};

/**
 * Write a Ghoul2 skeleton with its animation frames (.gla).
 * @param {object} gla
 * @param {string} gla.name path of the file, without extension
 * @param {object[]} gla.bones { name, parent (-1 for the root), basePose: 12 floats (3x4, row-major) }
 * @param {Float32Array} gla.frames numFrames * numBones * 12 floats: per bone the 3x4 matrix that takes
 *   the parent's frame matrix to this bone's (rotation must be free of scale)
 * @param {number} gla.numFrames
 * @returns {{ data: Buffer, clipped: number }} clipped = translations that did not fit the +-512 unit range
 */
const write_gla = (gla) => {
	const w = new ByteWriter();
	const bones = gla.bones;
	const num_bones = bones.length;
	const num_frames = gla.numFrames;
	let clipped = 0;

	w.buf.write('2LGA', 0, 'latin1');
	w.pos = 4;
	w.i32(6);
	w.str(gla.name, MAX_QPATH);
	w.f32(gla.scale ?? 1);
	w.i32(num_frames);
	const ofs_frames = w.pos; w.i32(0);
	w.i32(num_bones);
	const ofs_pool = w.pos; w.i32(0);
	const ofs_skel = w.pos; w.i32(0);
	const ofs_end = w.pos; w.i32(0);

	const children = bones.map(() => []);
	bones.forEach((b, i) => {
		if (b.parent >= 0)
			children[b.parent].push(i);
	});

	const table = w.pos;
	for (let i = 0; i < num_bones; i++)
		w.i32(0);

	w.set_i32(ofs_skel, w.pos);
	for (let i = 0; i < num_bones; i++) {
		const b = bones[i];
		w.set_i32(table + i * 4, w.pos - table);
		w.str(b.name, MAX_QPATH);
		w.u32(b.flags ?? 0);
		w.i32(b.parent);

		const m = b.basePose;
		for (let k = 0; k < 12; k++)
			w.f32(m[k]);

		// the full inverse (the game's own skeleton has scaled base poses: rotation x 0.64)
		const m00 = m[0], m01 = m[1], m02 = m[2], m10 = m[4], m11 = m[5], m12 = m[6], m20 = m[8], m21 = m[9], m22 = m[10];
		const det = m00 * (m11 * m22 - m12 * m21) - m01 * (m10 * m22 - m12 * m20) + m02 * (m10 * m21 - m11 * m20) || 1;
		const r3 = [
			(m11 * m22 - m12 * m21) / det, (m02 * m21 - m01 * m22) / det, (m01 * m12 - m02 * m11) / det,
			(m12 * m20 - m10 * m22) / det, (m00 * m22 - m02 * m20) / det, (m02 * m10 - m00 * m12) / det,
			(m10 * m21 - m11 * m20) / det, (m01 * m20 - m00 * m21) / det, (m00 * m11 - m01 * m10) / det
		];
		const inv = new Float32Array(12);
		for (let r = 0; r < 3; r++) {
			inv[r * 4] = r3[r * 3]; inv[r * 4 + 1] = r3[r * 3 + 1]; inv[r * 4 + 2] = r3[r * 3 + 2];
			inv[r * 4 + 3] = -(r3[r * 3] * m[3] + r3[r * 3 + 1] * m[7] + r3[r * 3 + 2] * m[11]);
		}

		for (let k = 0; k < 12; k++)
			w.f32(inv[k]);

		w.i32(children[i].length);
		for (const c of children[i])
			w.i32(c);
	}

	// compress every bone of every frame and share equal entries
	const pool = [];
	const pool_index = new Map();
	const frame_indices = new Uint32Array(num_frames * num_bones);
	const comp = Buffer.alloc(GLA_COMP_BONE_SIZE);

	for (let i = 0; i < num_frames * num_bones; i++) {
		const o = i * 12;
		const q = quat_from_3x4(gla.frames, o);
		for (let k = 0; k < 4; k++)
			comp.writeUInt16LE(Math.max(0, Math.min(65535, Math.round((q[k] + 2) * 16383))), k * 2);

		for (let k = 0; k < 3; k++) {
			const t = gla.frames[o + k * 4 + 3];
			const packed = Math.round((t + 512) * 64);
			if (packed < 0 || packed > 65535)
				clipped++;

			comp.writeUInt16LE(Math.max(0, Math.min(65535, packed)), 8 + k * 2);
		}

		const key = comp.toString('latin1');
		let index = pool_index.get(key);
		if (index === undefined) {
			index = pool.length;
			pool.push(Buffer.from(comp));
			pool_index.set(key, index);
		}

		frame_indices[i] = index;
	}

	w.set_i32(ofs_frames, w.pos);
	for (let i = 0; i < frame_indices.length; i++) {
		const v = frame_indices[i];
		w.u8(v & 0xFF);
		w.u8((v >> 8) & 0xFF);
		w.u8((v >> 16) & 0xFF);
	}

	w.pad(4);
	w.set_i32(ofs_pool, w.pos);
	for (const entry of pool) {
		w._need(GLA_COMP_BONE_SIZE);
		entry.copy(w.buf, w.pos);
		w.pos += GLA_COMP_BONE_SIZE;
	}

	w.set_i32(ofs_end, w.pos);
	return { data: w.result(), clipped };
};

/**
 * Vertices of a bolt (tag) triangle: vertex 2 is the origin, vertex 0 - vertex 2 the bolt's
 * x axis and (vertex 1 - vertex 2) / 2 its y axis.
 * @param {number[]} origin
 * @param {number[]} x_axis unit vector
 * @param {number[]} y_axis unit vector
 */
const bolt_triangle = (origin, x_axis, y_axis) => {
	const p = new Float32Array(9);
	for (let k = 0; k < 3; k++) {
		p[k] = origin[k] + x_axis[k];
		p[3 + k] = origin[k] + 2 * y_axis[k];
		p[6 + k] = origin[k];
	}

	return {
		positions: p,
		normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
		uvs: new Float32Array(6),
		indices: new Uint32Array([0, 1, 2]),
		flags: G2SURFACEFLAG_ISBOLT,
		shader: '[nomaterial]'
	};
};

module.exports = {
	write_md3,
	write_glm,
	write_gla,
	split_mesh,
	bolt_triangle,
	encode_md3_normal,
	MAX_SURFACE_VERTS,
	MAX_BONE_REFS,
	G2SURFACEFLAG_ISBOLT,
	G2SURFACEFLAG_OFF
};
