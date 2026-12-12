/*!
	wow.export (https://github.com/Kruithne/wow.export)
	License: MIT
 */

// Jedi Academy map from exported World of Warcraft map tiles, in the NicJK "tworld" format: the drawn world (terrain,
// buildings and doodads, every model once with its placements as instances) in maps/<name>.tworld, which NicJK's
// Vulkan renderer draws; the game's .bsp holds only the collision (ground and buildings), the player starts and the
// sky, and is written by NicJK's collision BSP writer (tools: write_collision_bsp_wow.py) from the triangles saved
// here. Reads the OBJ tile export of wow.export (terrain with baked textures, placement CSVs, WMO doodad CSVs).
//
// Placements follow wow.export's Blender add-on exactly: OBJ files are Y-up (turned +90 degrees about X); an ADT
// placement sits at (MAX - X, -(MAX - Z), Y) with Euler angles (Z, X, 90 + Y) applied X then Y then Z; a WMO's doodads
// sit in the WMO placement's space with the Euler angles of their quaternion plus 90 degrees about X.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const JAMapBuilder = require('./JAMapBuilder');
const { read_obj, read_mtl, read_csv, angles_matrix } = JAMapBuilder;
const PNGWriter = require('../../png-writer');

const MAX_SIZE = 51200 / 3; // half the width of the WoW world, in yards
const UNITS_PER_YARD = 36; // 1 yard = 0.9144 m; the game's unit is an inch (39.37 per metre)
const COLLISION_LIMIT = 65000; // collision has to stay within this many units of the origin
// tworld material flags (rd-vulkan/tr_tworld.cpp): blended pass; bits 1-3 animation (1 water ripples); bits 8-15
// opacity * 255 (0 = opaque)
const TWMAT_BLEND = 1;
const TWMAT_WATER = 1 << 1;
const VIEWER_TIME_OF_DAY = 1440; // the map viewer's default time of day (half-minutes: noon)
const WATER_DEPTH = 2048; // water volumes reach this far under the surface (game units; the ground stops players)
const WMO_WATER_DEPTH = 384; // a WMO pool or canal: shallow, so floors under it stay dry
// the map viewer's liquid colours by kind (LiquidRenderer LIQUID_COLORS), when LiquidType has none
const LIQUID_COLORS = {
	water: [0.0, 0.2, 0.5],
	ocean: [0.0, 0.1, 0.4],
	magma: [0.6, 0.15, 0.0],
	slime: [0.2, 0.5, 0.1]
};
const DEG = Math.PI / 180;

const slug = (s, max = 40) => (s.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, max) || 'x');

// 3x3 row-major helpers
const mul3 = (a, b) => [0, 1, 2].flatMap(r => [0, 1, 2].map(c => a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c]));
const apply3 = (m, v) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
const RX_NEG90 = [1, 0, 0, 0, 0, 1, 0, -1, 0]; // undoes the +90 about X already in the meshes

// Blender's Quaternion((w, x, y, z)).to_euler() (XYZ): angles (a, b, c) with R = Rz(c) Ry(b) Rx(a)
const quat_euler = (w, x, y, z) => {
	const r20 = 2 * (x * z - w * y), r21 = 2 * (y * z + w * x), r22 = 1 - 2 * (x * x + y * y);
	const r10 = 2 * (x * y + w * z), r00 = 1 - 2 * (y * y + z * z);
	const b = Math.asin(Math.max(-1, Math.min(1, -r20)));
	return [Math.atan2(r21, r22), b, Math.atan2(r10, r00)];
};
const euler_matrix = (a, b, c) => angles_matrix(b / DEG, c / DEG, a / DEG); // pitch = Y, yaw = Z, roll = X

class JATWorldBuilder {
	/**
	 * @param {string} export_dir folder of the wow.export OBJ map export
	 * @param {string} name map name (maps/<name>.bsp)
	 * @param {object} opts { game: folder the map is written into (a mod folder), tools: folder of
	 *   write_collision_bsp_wow.py, python: interpreter, title: shown in the game, log }
	 */
	constructor(export_dir, name, opts = {}) {
		this.dir = path.resolve(export_dir);
		this.name = slug(name, 24);
		this.game = path.resolve(opts.game ?? path.join(export_dir, this.name + '_ja'));
		this.tools = opts.tools ?? null;
		this.python = opts.python ?? 'py';
		this.title = opts.title ?? this.name;
		this.log = opts.log ?? (() => {});
		// the WoW map ID: its light (sky, sun, ambient, liquid colours) comes from the game's Light tables
		this.map_id = opts.map_id ?? globalThis.__jamap?.id ?? null;
		this.texture_dir = 'textures/wow/' + this.name.replace(/^wow_/, '');
		this.extra_shaders = []; // whole shader texts (liquids)
		this.col_instances = []; // collision-only meshes: { tris: Float32Array (mesh space, 9 per triangle), m: 12 floats }
		this.col_mesh_of = new Map(); // phys OBJ -> Float32Array | null
		this.water_boxes = []; // [[x0, y0, z0], [x1, y1, z1]] game units
		this.light = null; // WoW light at the map's middle (see read_light)
		this.sky_shader = this.texture_dir + '/sky';
		this.issues = [];
		this.materials = []; // { shader, tex, kind }
		this.material_index = new Map(); // shader -> index
		this.textures = new Map(); // source file -> game path
		this.meshes = []; // { verts: Float32Array (8 per vertex), indexes: Uint32Array, subs: [{ material, first, count }], center, radius, collide }
		this.mesh_of = new Map(); // source OBJ + kind -> mesh index
		this.instances = []; // { mesh, m: 12 floats }
		this.files = [];
	}

	issue(text) {
		if (!this.issues.includes(text))
			this.issues.push(text);
		this.log('JA tworld: ' + text);
	}

	async write(rel, data) {
		const full = path.join(this.game, rel);
		await fsp.mkdir(path.dirname(full), { recursive: true });
		await fsp.writeFile(full, data);
		this.files.push(rel);
	}

	/** The material (shader) of a texture file, copied into the map's texture folder once. */
	async material_for(file, kind, blend = null) {
		// blend: how WoW draws it - 'key' (alpha test), 'blend' (alpha blend), 'add', 'mod', 'mod2x', or null (an M2's
		// default alpha test, opaque for the rest)
		if (blend === null && kind === 'm2')
			blend = 'key';
		const key = (file ?? '') + '|' + kind + '|' + blend;
		if (this.material_index.has(key))
			return this.material_index.get(key);

		let shader = this.texture_dir + '/notexture';
		if (file) {
			try {
				await fsp.access(file);
				let tex = this.textures.get(file.toLowerCase());
				if (!tex) {
					const taken = new Set(this.textures.values());
					const base = slug(path.basename(file, path.extname(file)), 30);
					tex = this.texture_dir + '/' + base;
					for (let n = 1; taken.has(tex); n++)
						tex = this.texture_dir + '/' + base.slice(0, 26) + '_' + n;
					const full = path.join(this.game, tex + path.extname(file).toLowerCase());
					await fsp.mkdir(path.dirname(full), { recursive: true });
					await fsp.copyFile(file, full);
					this.files.push(tex + path.extname(file).toLowerCase());
					this.textures.set(file.toLowerCase(), tex);
				}
				shader = tex + ({ key: '_c', blend: '_b', add: '_a', mod: '_m', mod2x: '_m2' }[blend] ?? '');
				this.materials_tex = this.materials_tex ?? new Map();
				this.materials_tex.set(shader, { tex, kind, blend });
			} catch (e) {
				this.issue('texture not found: ' + path.relative(this.dir, file));
			}
		}

		let index = this.materials.findIndex(m => m.shader === shader);
		if (index < 0) {
			index = this.materials.length;
			// (blended materials go to the renderer's blended pass, drawn after the opaque world)
			this.materials.push({ shader, kind, flags: ['blend', 'add', 'mod', 'mod2x'].includes(blend) ? TWMAT_BLEND : 0 });
		}
		this.material_index.set(key, index);
		return index;
	}

	/**
	 * Texture layer count of each of a tile's 256 chunks (row * 16 + column), from the tile's _tex0.adt in the game
	 * data (the export folder is named after the map's directory), or null.
	 */
	async chunk_layers(tile) {
		const m = /^adt_(\d+)_(\d+)\.obj$/i.exec(tile);
		if (!m)
			return null;
		const core = require('../../core');
		if (!core.view?.casc)
			return null;
		const ADTLoader = require('../loaders/ADTLoader');
		const map_dir = path.basename(this.dir).toLowerCase();
		const data = await core.view.casc.getFileByName('world/maps/' + map_dir + '/' + map_dir + '_' + m[1] + '_' + m[2] + '_tex0.adt');
		const adt = new ADTLoader(data);
		adt.loadTex({ flags: 0 });
		return adt.texChunks.map(c => c?.layers?.length ?? 0);
	}

	/**
	 * How WoW blends each material of an exported model (OBJ material name -> 'key' / 'blend' / 'add' / 'mod' /
	 * 'mod2x'), from the JSON wow.export writes next to the OBJ. Opaque materials are left out.
	 */
	async blends_of(file) {
		const out = new Map();
		let j;
		try {
			j = JSON.parse(await fsp.readFile(file.replace(/\.obj$/i, '.json'), 'utf8'));
		} catch (e) {
			return out;
		}
		const textures = j.textures ?? [];
		const set = (name, mode) => {
			if (name && mode && !out.has(name))
				out.set(name, mode);
		};
		if (j.fileType === 'wmo') {
			// WMO blend modes: 0 opaque, 1 alpha key, 2 alpha, 3 additive, 4 modulate, 5 modulate 2x, 6+ additive kinds
			const modes = [null, 'key', 'blend', 'add', 'mod', 'mod2x', 'add', 'add'];
			for (const m of j.materials ?? []) {
				const t = textures.find(t => t.fileDataID === m.texture1);
				set(t?.mtlName, modes[m.blendMode] ?? null);
			}
		} else {
			// M2 blending modes: 0 opaque, 1 alpha key, 2 alpha, 3 no-alpha add, 4 add, 5 mod, 6 mod2x, 7 blend add
			const modes = ['key', 'key', 'blend', 'add', 'add', 'mod', 'mod2x', 'add'];
			for (const u of j.skin?.textureUnits ?? []) {
				const mode = modes[j.materials?.[u.materialIndex]?.blendingMode] ?? 'key';
				const tex = textures[j.textureCombos?.[u.textureComboIndex]];
				// (a texture drawn both opaque and blended keeps the first, the base layer)
				set(tex?.mtlName, mode);
			}
		}
		return out;
	}

	/**
	 * One OBJ as a mesh: corners welded into vertices, triangles grouped by material.
	 * @param {function} place (x, y, z of the OBJ, Y-up) -> mesh-local position (game units)
	 * @param {function} turn normal -> mesh-local normal
	 */
	async mesh_for(file, kind, place, turn, key = file.toLowerCase() + '|' + kind, keep_tri = null) {
		if (this.mesh_of.has(key))
			return this.mesh_of.get(key);

		let index = -1;
		try {
			const obj = await read_obj(file);
			const mtl = obj.mtllib ? await read_mtl(path.resolve(path.dirname(file), obj.mtllib)) : new Map();
			const blends = kind === 'terrain' ? new Map() : await this.blends_of(file);
			const verts = [], indexes = [], subs = [];
			const weld = new Map();
			const P = new Map(), N = new Map();
			const pos_of = (i) => { let p = P.get(i); if (!p) P.set(i, p = place(obj.positions[i * 3], obj.positions[i * 3 + 1], obj.positions[i * 3 + 2])); return p; };
			const nrm_of = (i) => { let n = N.get(i); if (!n) { n = turn([obj.normals[i * 3], obj.normals[i * 3 + 1], obj.normals[i * 3 + 2]]); const l = Math.hypot(...n) || 1; N.set(i, n = n.map(v => v / l)); } return n; };
			const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
			for (let [material, corners] of obj.groups) {
				if (corners.length === 0)
					continue;
				if (keep_tri) {
					const kept = [];
					for (let t = 0; t + 2 < corners.length; t += 3)
						if (keep_tri(obj, corners[t], corners[t + 1], corners[t + 2]))
							kept.push(corners[t], corners[t + 1], corners[t + 2]);
					if (kept.length === 0)
						continue;
					corners = kept;
				}
				const mat = await this.material_for(mtl.get(material) ?? null, kind, blends.get(material) ?? null);
				const first = indexes.length;
				for (const c of corners) {
					const k = c[0] + '/' + c[1] + '/' + c[2];
					let v = weld.get(k);
					if (v === undefined) {
						v = verts.length / 8;
						weld.set(k, v);
						const p = pos_of(c[0]);
						const n = c[2] >= 0 ? nrm_of(c[2]) : [0, 0, 1];
						const u = c[1] >= 0 ? obj.uvs[c[1] * 2] : 0, t = c[1] >= 0 ? obj.uvs[c[1] * 2 + 1] : 0;
						verts.push(p[0], p[1], p[2], n[0], n[1], n[2], u, 1 - t);
						for (let a = 0; a < 3; a++) {
							lo[a] = Math.min(lo[a], p[a]);
							hi[a] = Math.max(hi[a], p[a]);
						}
					}
					indexes.push(v);
				}
				subs.push({ material: mat, first, count: indexes.length - first });
			}
			if (indexes.length === 0)
				throw new Error('no triangles');
			// (submeshes of one material merged: the renderer draws a submesh per material)
			const center = [0, 1, 2].map(a => (lo[a] + hi[a]) / 2);
			let radius = 0;
			for (let i = 0; i < verts.length; i += 8)
				radius = Math.max(radius, Math.hypot(verts[i] - center[0], verts[i + 1] - center[1], verts[i + 2] - center[2]));
			index = this.meshes.length;
			this.meshes.push({ verts: new Float32Array(verts), indexes: new Uint32Array(indexes), subs, center, radius, kind, file });
		} catch (e) {
			this.issue('model not converted: ' + path.relative(this.dir, file) + ' (' + e.message + ')');
		}
		this.mesh_of.set(key, index);
		return index;
	}

	/**
	 * An M2's own collision mesh (<model>.phys.obj, written by wow.export with "export collision"), placed like the
	 * model: what WoW lets players bump into (tree trunks, crates, fences), not the leaves and grass.
	 */
	async place_collision(file, rot, scale, origin, model_place) {
		const phys = file.replace(/\.obj$/i, '.phys.obj');
		let tris = this.col_mesh_of.get(phys.toLowerCase());
		if (tris === undefined) {
			tris = null;
			try {
				const obj = await read_obj(phys);
				const out = [];
				for (const [, corners] of obj.groups)
					for (const c of corners) {
						const i = c[0] * 3;
						out.push(...model_place(obj.positions[i], obj.positions[i + 1], obj.positions[i + 2]));
					}
				if (out.length >= 9)
					tris = new Float32Array(out);
			} catch (e) {
				// (no collision mesh: the model is walked through, as in WoW)
			}
			this.col_mesh_of.set(phys.toLowerCase(), tris);
		}
		this.place_tris(tris, rot, scale, origin);
	}

	/**
	 * A WMO's liquids (MLIQ of its groups, from the JSON next to the OBJ): meshes in mesh space per liquid kind, and
	 * the rows of liquid cells (four mesh-space corners and the kind) for water volumes. Cached per WMO.
	 * The map viewer leaves these out; WoW draws them (canals, fountains, pools inside buildings).
	 */
	async wmo_liquids(file, model_place) {
		const key = file.toLowerCase();
		this.wmo_liq_of = this.wmo_liq_of ?? new Map();
		if (this.wmo_liq_of.has(key))
			return this.wmo_liq_of.get(key);
		let out = null;
		try {
			const j = JSON.parse(await fsp.readFile(file.replace(/\.obj$/i, '.json'), 'utf8'));
			const UNIT = 4.1666625;
			const parts = new Map(), rows = [];
			for (const g of j.groups ?? []) {
				const lq = g.liquid;
				if (g.enabled === false || !lq || !lq.vertices?.length || !lq.tiles?.length)
					continue;
				for (let ty = 0; ty < lq.tileY; ty++) {
					let run = -1, run_info = null;
					for (let tx = 0; tx <= lq.tileX; tx++) {
						const tile = tx < lq.tileX ? lq.tiles[ty * lq.tileX + tx] : 0x0F;
						const on = (tile & 0x0F) !== 0x0F;
						// the kind: the group's LiquidType when the WMO says so (MOHD flag 4), else the tile's legacy kind
						const type = on ? (((j.flags ?? 0) & 4) && g.liquidType ? g.liquidType : [1, 2, 3, 4][tile & 3]) : 0;
						const info = on ? await this.liquid_info(type, 0) : null;
						const P = (x, y) => {
							const v = lq.vertices[y * lq.vertX + x];
							const wx = lq.corner[0] + x * UNIT, wy = lq.corner[1] + y * UNIT, wz = v?.height ?? lq.corner[2];
							return model_place(wx, wz, -wy);
						};
						if (on) {
							let part = parts.get(info);
							if (!part)
								parts.set(info, part = { verts: [], indexes: [] });
							const base = part.verts.length / 8;
							for (const [x, y] of [[tx, ty], [tx + 1, ty], [tx, ty + 1], [tx + 1, ty + 1]]) {
								const p = P(x, y);
								const wx = lq.corner[0] + x * UNIT, wy = lq.corner[1] + y * UNIT;
								part.verts.push(p[0], p[1], p[2], 0, 0, 1, wx * 0.06 * (info.float0 || 1), wy * 0.06 * (info.float0 || 1));
							}
							part.indexes.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
						}
						// rows of cells of one kind become water volumes
						if (run >= 0 && (!on || info !== run_info)) {
							if (run_info.category !== 'magma')
								rows.push({ corners: [P(run, ty), P(tx, ty), P(run, ty + 1), P(tx, ty + 1)] });
							run = -1;
						}
						if (on && run < 0) {
							run = tx;
							run_info = info;
						}
					}
				}
			}
			const meshes = [];
			for (const [info, part] of parts) {
				const material = await this.liquid_material(info);
				const verts = new Float32Array(part.verts);
				const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
				for (let i = 0; i < verts.length; i += 8)
					for (let a = 0; a < 3; a++) {
						lo[a] = Math.min(lo[a], verts[i + a]);
						hi[a] = Math.max(hi[a], verts[i + a]);
					}
				const center = [0, 1, 2].map(a => (lo[a] + hi[a]) / 2);
				let radius = 0;
				for (let i = 0; i < verts.length; i += 8)
					radius = Math.max(radius, Math.hypot(verts[i] - center[0], verts[i + 1] - center[1], verts[i + 2] - center[2]));
				meshes.push(this.meshes.length);
				this.meshes.push({ verts, indexes: new Uint32Array(part.indexes), subs: [{ material, first: 0, count: part.indexes.length }], center, radius, kind: 'liquid', file });
			}
			if (meshes.length || rows.length)
				out = { meshes, rows };
		} catch (e) {
			out = null;
		}
		this.wmo_liq_of.set(key, out);
		return out;
	}

	/** Place a WMO's liquids: their meshes, and water volumes around each row of cells (world-space bounds). */
	place_wmo_liquids(liq, rot, scale, origin) {
		if (!liq)
			return;
		for (const mesh of liq.meshes)
			this.place(mesh, rot, scale, origin);
		const r = rot.map(v => v * scale);
		for (const row of liq.rows) {
			const pts = row.corners.map(p => [r[0] * p[0] + r[1] * p[1] + r[2] * p[2] + origin[0], r[3] * p[0] + r[4] * p[1] + r[5] * p[2] + origin[1], r[6] * p[0] + r[7] * p[1] + r[8] * p[2] + origin[2]]);
			const top = Math.max(...pts.map(p => p[2]));
			this.water_boxes.push([
				[Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), top - WMO_WATER_DEPTH],
				[Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1])), top]
			]);
		}
	}

	/** A collision-only placement of mesh-space triangles. */
	place_tris(tris, rot, scale, origin) {
		if (!tris || tris.length < 9)
			return;
		const r = rot.map(v => v * scale);
		this.col_instances.push({ tris, m: [r[0], r[1], r[2], origin[0], r[3], r[4], r[5], origin[1], r[6], r[7], r[8], origin[2]] });
	}

	/**
	 * What WoW collides with in a WMO: the triangles of its groups (LOD 0, the groups the export enabled) flagged
	 * collidable in MOPY / MPY2 - collision faces (also the invisible ones, material 0xFF) and render faces that are
	 * not detail. Read from the group files in the game data (ids in the JSON next to the OBJ), in mesh space.
	 * Null when that is not possible (the render mesh is solid then).
	 */
	async wmo_collision(file, model_place) {
		const key = file.toLowerCase();
		this.wmo_col_of = this.wmo_col_of ?? new Map();
		if (this.wmo_col_of.has(key))
			return this.wmo_col_of.get(key);
		let out = null;
		try {
			const core = require('../../core');
			const j = JSON.parse(await fsp.readFile(file.replace(/\.obj$/i, '.json'), 'utf8'));
			const groups = j.groups ?? [];
			const ids = j.groupIDs ?? [];
			if (!core.view?.casc || groups.length === 0 || ids.length < groups.length)
				throw new Error('no group ids');
			const tris = [];
			for (let g = 0; g < groups.length; g++) {
				if (groups[g].enabled === false)
					continue;
				const data = await core.view.casc.getFile(ids[g]);
				let flags = null, flag_size = 1, indices = null, verts = null;
				const read_chunks = (end) => {
					while (data.offset + 8 <= end) {
						const id = data.readUInt32LE(), size = data.readUInt32LE(), next = data.offset + size;
						if (id === 0x4D4F4750) { // MOGP: 68-byte header, then the group's chunks
							data.move(68);
							read_chunks(next);
						} else if (id === 0x4D4F5059) { // MOPY: flags u8, material u8
							flags = data.readUInt8(size); flag_size = 2;
						} else if (id === 0x4D505932) { // MPY2: flags u16, material u16
							flags = data.readUInt16LE(size / 2); flag_size = 2;
							flags.mpy2 = true;
						} else if (id === 0x4D4F5649) { // MOVI
							indices = data.readUInt16LE(size / 2);
						} else if (id === 0x4D4F5658) { // MOVX
							indices = data.readUInt32LE(size / 4);
						} else if (id === 0x4D4F5654) { // MOVT
							verts = data.readFloatLE(size / 4);
						}
						data.seek(next);
					}
				};
				read_chunks(data.byteLength);
				if (!flags || !indices || !verts)
					throw new Error('group ' + g + ' without collision data');
				for (let t = 0; t * 3 + 2 < indices.length; t++) {
					const f = flags.mpy2 ? flags[t * 2] : flags[t * 2], mat = flags.mpy2 ? flags[t * 2 + 1] : flags[t * 2 + 1];
					const collidable = (f & 0x08) || ((f & 0x20) && !(f & 0x04)) || mat === (flags.mpy2 ? 0xFFFF : 0xFF);
					if (!collidable)
						continue;
					for (let k = 0; k < 3; k++) {
						const v = indices[t * 3 + k] * 3;
						// (the OBJ's axes: x, z, -y of the file)
						tris.push(...model_place(verts[v], verts[v + 2], -verts[v + 1]));
					}
				}
			}
			out = new Float32Array(tris);
		} catch (e) {
			this.issue('WMO collision flags not read for ' + path.basename(file) + ' (' + e.message + '): its drawn mesh is solid');
			out = null;
		}
		this.wmo_col_of.set(key, out);
		return out;
	}

	/** Place a mesh: rotation (3x3, applied to the mesh), uniform scale and origin (game units). */
	place(mesh, rot, scale, origin) {
		if (mesh < 0)
			return;
		const m = this.meshes[mesh];
		const r = rot.map(v => v * scale);
		const mat = [r[0], r[1], r[2], origin[0], r[3], r[4], r[5], origin[1], r[6], r[7], r[8], origin[2]];
		const c = apply3(r, m.center);
		this.instances.push({ mesh, m: mat, center: [c[0] + origin[0], c[1] + origin[1], c[2] + origin[2]], radius: m.radius * scale });
	}

	async build() {
		const S = UNITS_PER_YARD;
		const entries = await fsp.readdir(this.dir);
		const tiles = entries.filter(f => /^adt_\d+_\d+\.obj$/i.test(f)).sort();
		if (tiles.length === 0)
			throw new Error('No map tiles (adt_X_Y.obj) in ' + this.dir + '. Export the map tiles as OBJ first.');

		// centre: the middle of the terrain's extent (yards, Z up)
		const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
		const tile_mid = new Map();
		for (const tile of tiles) {
			const obj = await read_obj(path.join(this.dir, tile));
			const tl = [Infinity, Infinity], th = [-Infinity, -Infinity];
			for (let i = 0; i < obj.positions.length; i += 3) {
				tl[0] = Math.min(tl[0], obj.positions[i]); th[0] = Math.max(th[0], obj.positions[i]);
				tl[1] = Math.min(tl[1], -obj.positions[i + 2]); th[1] = Math.max(th[1], -obj.positions[i + 2]);
			}
			tile_mid.set(tile, [(tl[0] + th[0]) / 2, (tl[1] + th[1]) / 2]);
			for (let i = 0; i < obj.positions.length; i += 3) {
				const g = [obj.positions[i], -obj.positions[i + 2], obj.positions[i + 1]];
				for (let k = 0; k < 3; k++) {
					lo[k] = Math.min(lo[k], g[k]);
					hi[k] = Math.max(hi[k], g[k]);
				}
			}
		}
		// The middle: where the buildings are (the playable part of a WoW map - a battleground's bases, a city - is
		// built up; the tiles around it are scenery), else the middle of the terrain. The player starts are nearest it
		// and the collision reaches 65000 units from it.
		const centre = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]];
		{
			// (the densest group of buildings: a map with several built-up areas far apart - a raid - keeps the
			// biggest one in the middle)
			const pts = [];
			for (const csv_file of entries.filter(f => /^adt_\d+_\d+_ModelPlacementInformation\.csv$/i.test(f)))
				for (const row of await read_csv(path.join(this.dir, csv_file)))
					if ((row.Type ?? '').toLowerCase() === 'wmo')
						pts.push([MAX_SIZE - parseFloat(row.PositionX), -(MAX_SIZE - parseFloat(row.PositionZ))]);
			if (pts.length > 0) {
				const R = 800;
				let best = pts[0], best_n = -1;
				for (const p of pts) {
					const n = pts.filter(q => Math.hypot(q[0] - p[0], q[1] - p[1]) < R).length;
					if (n > best_n)
						[best, best_n] = [p, n];
				}
				const near = pts.filter(q => Math.hypot(q[0] - best[0], q[1] - best[1]) < R);
				centre[0] = near.reduce((s, q) => s + q[0], 0) / near.length;
				centre[1] = near.reduce((s, q) => s + q[1], 0) / near.length;
			}
		}
		// what lies further than this from the middle is left out (yards)
		const keep_radius = this.keep_radius ?? 3000;
		const too_far = (yards) => Math.hypot(yards[0] - centre[0], yards[1] - centre[1]) > keep_radius;
		this.centre = centre;
		const to_game = (g) => [(g[0] - centre[0]) * S, (g[1] - centre[1]) * S, (g[2] - centre[2]) * S];
		const stats = { tiles: 0, wmo: 0, m2: 0, doodadsInWmo: 0, uniqueModels: 0 };

		// terrain: one mesh per tile, already in place
		for (const tile of tiles) {
			if (too_far(tile_mid.get(tile))) {
				stats.tilesLeftOut = (stats.tilesLeftOut ?? 0) + 1;
				continue;
			}
			// chunks without texture layers are not drawn by WoW or the map viewer (the bake leaves them black): left out,
			// so nothing stands on ground that is not there
			let keep_tri = null;
			try {
				const layers = await this.chunk_layers(tile);
				if (layers?.some(n => n === 0)) {
					keep_tri = (obj, a, b, c) => {
						if (a[1] < 0 || b[1] < 0 || c[1] < 0)
							return true;
						const u = (obj.uvs[a[1] * 2] + obj.uvs[b[1] * 2] + obj.uvs[c[1] * 2]) / 3;
						const t = (obj.uvs[a[1] * 2 + 1] + obj.uvs[b[1] * 2 + 1] + obj.uvs[c[1] * 2 + 1]) / 3;
						const col = Math.min(15, Math.max(0, Math.floor(u * 16)));
						const row = Math.min(15, Math.max(0, Math.floor((1 - t) * 16)));
						return layers[row * 16 + col] > 0;
					};
					stats.untexturedChunks = (stats.untexturedChunks ?? 0) + layers.filter(n => n === 0).length;
				}
			} catch (e) {
				// (an export without the chunk list keeps every chunk)
			}
			const mesh = await this.mesh_for(path.join(this.dir, tile), 'terrain', (x, y, z) => to_game([x, -z, y]), (n) => [n[0], -n[2], n[1]], undefined, keep_tri);
			if (mesh >= 0) {
				this.meshes[mesh].collide = true;
				this.place(mesh, [1, 0, 0, 0, 1, 0, 0, 0, 1], 1, [0, 0, 0]);
				stats.tiles++;
			}
		}

		// models: meshes turned +90 about X (Y-up OBJ to Z-up) and scaled to game units once; placements as instances
		const model_place = (x, y, z) => [x * S, -z * S, y * S];
		const model_turn = (n) => [n[0], -n[2], n[1]];
		const seen = new Set();
		for (const csv_file of entries.filter(f => /^adt_\d+_\d+_ModelPlacementInformation\.csv$/i.test(f)).sort()) {
			for (const row of await read_csv(path.join(this.dir, csv_file))) {
				const type = (row.Type ?? '').toLowerCase();
				if (type !== 'wmo' && type !== 'm2')
					continue;
				const id = type + ':' + row.ModelId;
				if (row.ModelId && row.ModelId !== '0') {
					if (seen.has(id))
						continue; // (objects on a tile border are listed by both tiles)
					seen.add(id);
				}
				const file = path.resolve(this.dir, row.ModelFile);
				if (too_far([MAX_SIZE - parseFloat(row.PositionX), -(MAX_SIZE - parseFloat(row.PositionZ))]))
					continue;
				const mesh = await this.mesh_for(file, type, model_place, model_turn);
				if (mesh < 0)
					continue;
				const wmo_col = type === 'wmo' ? await this.wmo_collision(file, model_place) : null;
				if (type === 'wmo' && !wmo_col)
					this.meshes[mesh].collide = true;
				const s = parseFloat(row.ScaleFactor) || 1;
				const yards = [MAX_SIZE - parseFloat(row.PositionX), -(MAX_SIZE - parseFloat(row.PositionZ)), parseFloat(row.PositionY)];
				const origin = to_game(yards);
				const rot = angles_matrix(parseFloat(row.RotationX) || 0, 90 + (parseFloat(row.RotationY) || 0), parseFloat(row.RotationZ) || 0);
				this.place(mesh, rot, s, origin);
				if (wmo_col)
					this.place_tris(wmo_col, rot, s, origin);
				if (type === 'wmo')
					this.place_wmo_liquids(await this.wmo_liquids(file, model_place), rot, s, origin);
				if (type === 'm2')
					await this.place_collision(file, rot, s, origin, model_place);
				stats[type]++;

				// a WMO's doodads, in the WMO placement's space
				if (type === 'wmo') {
					const dcsv = file.replace(/\.obj$/i, '_ModelPlacementInformation.csv');
					let drows = [];
					try {
						drows = await read_csv(dcsv);
					} catch (e) {
						drows = [];
					}
					for (const d of drows) {
						const dfile = path.resolve(path.dirname(dcsv), d.ModelFile);
						const dmesh = await this.mesh_for(dfile, 'm2', model_place, model_turn);
						if (dmesh < 0)
							continue;
						const e = quat_euler(parseFloat(d.RotationW) || 0, parseFloat(d.RotationX) || 0, parseFloat(d.RotationY) || 0, parseFloat(d.RotationZ) || 0);
						const rd = euler_matrix(e[0] + 90 * DEG, e[1], e[2]);
						const ds = parseFloat(d.ScaleFactor) || 1;
						const local = apply3(rot, [parseFloat(d.PositionX) * S * s, parseFloat(d.PositionY) * S * s, parseFloat(d.PositionZ) * S * s]);
						const drot = mul3(mul3(rot, rd), RX_NEG90), dorigin = [origin[0] + local[0], origin[1] + local[1], origin[2] + local[2]];
						this.place(dmesh, drot, s * ds, dorigin);
						await this.place_collision(dfile, drot, s * ds, dorigin, model_place);
						stats.doodadsInWmo++;
					}
				}
			}
		}
		stats.uniqueModels = this.meshes.length - stats.tiles;

		// WoW's light at the middle of the map, then the liquids (their colours come from it)
		await this.read_light(centre);
		await this.build_liquids(tiles.filter(t => !too_far(tile_mid.get(t))), to_game, stats);
		this.stats = stats;

		await this.write_tworld();
		await this.write_shaders();
		const col = await this.write_collision();
		await this.write_entities(col);
		await this.write_sky();
		await this.write('scripts/' + this.name + '.arena', '{\nmap "' + this.name + '"\nlongname "' + this.title.replace(/"/g, '') + '"\ntype "ffa duel team"\n}\n');

		this.report = { map: this.name, title: this.title, centreYards: centre, unitsPerYard: S, stats, meshes: this.meshes.length, instances: this.instances.length, materials: this.materials.length, collision: col.report, spawns: col.spawns.length, issues: this.issues };
		await fsp.writeFile(path.join(this.dir, this.name + '_tworld_report.json'), JSON.stringify(this.report, null, '\t'));
		return this.report;
	}

	/**
	 * WoW's light at the middle of the map, as the map viewer works it out (FogDataProvider: Light, LightParams,
	 * LightData at the viewer's default time of day): sun direction and colour, ambient, the six sky colours (top to
	 * horizon) and the close river / ocean colours.
	 */
	async read_light(centre) {
		if (this.map_id === null || this.map_id === undefined)
			return;
		try {
			const FogDataProvider = require('../../map-viewer/FogDataProvider');
			const fog = new FogDataProvider(this.map_id);
			fog.time_of_day = VIEWER_TIME_OF_DAY;
			await fog.load();
			if (!fog.loaded)
				return;
			// (the viewer's camera space: terrain OBJ coordinates, Y up)
			fog.update([centre[0], centre[2] + 50, -centre[1]]);
			const lu = fog.light_uniforms, lc = fog.liquid_colors;
			const d = lu.light_dir;
			this.light = {
				sun_dir: [d[0], -d[2], d[1]],
				direct: [...lu.direct_color],
				ambient: [...lu.ambient_color],
				sky: fog.sky_colors.map(c => [...c]),
				river: [...lc.close_river_color],
				ocean: [...lc.close_ocean_color]
			};
		} catch (e) {
			this.issue('light not read (' + e.message + '): plain daylight used');
		}
	}

	/** LiquidType / LiquidObject / LiquidTypeXTexture, loaded once (as the map viewer's LiquidRenderer reads them). */
	async liquid_tables() {
		if (this._liquid_tables)
			return this._liquid_tables;
		const WDCReader = require('../../db/WDCReader');
		const load = async (name) => {
			try {
				const t = new WDCReader('DBFilesClient/' + name + '.db2');
				await t.parse();
				t.preload();
				return t;
			} catch (e) {
				return null;
			}
		};
		const lt = await load('LiquidType'), lo = await load('LiquidObject'), ltxt = await load('LiquidTypeXTexture');
		const textures = new Map();
		if (ltxt)
			for (const [, row] of ltxt.getAllRows()) {
				if (!row.LiquidTypeID)
					continue;
				if (!textures.has(row.LiquidTypeID))
					textures.set(row.LiquidTypeID, []);
				textures.get(row.LiquidTypeID).push({ id: row.FileDataID, order: row.OrderIndex ?? 0 });
			}
		for (const list of textures.values())
			list.sort((a, b) => a.order - b.order);
		return this._liquid_tables = { lt, lo, textures };
	}

	/** How the map viewer draws a liquid (LiquidRenderer._get_liquid_info): colour, flags, UV mode and texture. */
	async liquid_info(liquid_type, liquid_object) {
		const key = liquid_type + '_' + liquid_object;
		this._liquid_info = this._liquid_info ?? new Map();
		if (this._liquid_info.has(key))
			return this._liquid_info.get(key);
		const { lt, lo, textures } = await this.liquid_tables();
		const category = [2, 14, 15].includes(liquid_type) ? 'ocean' : [3, 4, 7, 8, 19].includes(liquid_type) ? 'magma' : [5, 6, 9, 17, 20, 21].includes(liquid_type) ? 'slime' : 'water';
		const info = { type: liquid_type, category, material_id: 1, color: LIQUID_COLORS[category], flags: 0, float0: 1, float1: 0, texture_id: 0 };
		let type = liquid_type;
		if (liquid_object >= 42 && lo) {
			const row = lo.getRow(liquid_object);
			if (row)
				type = row.LiquidTypeID ?? type;
		}
		info.type = type;
		const row = lt?.getRow(type);
		if (row) {
			info.material_id = row.MaterialID ?? 1;
			info.flags = row.Flags ?? 0;
			if (row.Float) {
				info.float0 = row.Float[0] ?? 1;
				info.float1 = row.Float[1] ?? 0;
			}
			const c = row.Color;
			if (c && (c[0] > 0 || c[1] > 0 || c[2] > 0))
				info.color = [c[2] / 255, c[1] / 255, c[0] / 255];
			const list = textures.get(type);
			if (list?.length)
				info.texture_id = list[0].id;
			else if (row.Texture?.[0]) {
				const listfile = require('../../casc/listfile');
				info.texture_id = listfile.getByFilename(row.Texture[0].replace(/\\/g, '/').replace(/%d/g, '0').toLowerCase()) || 0;
			}
		}
		// the viewer's colour: the scene's close ocean / river colour for ocean and ordinary water
		if (this.light) {
			if (info.flags & 1024)
				info.color = this.light.ocean;
			else if (info.flags === 15)
				info.color = this.light.river;
		}
		info.magma = [2, 4].includes(info.material_id);
		this._liquid_info.set(key, info);
		return info;
	}

	/**
	 * The liquid's material: the viewer draws colour + texture at 0.7 opacity, lit (magma unlit); the texture written
	 * here is that sum, drawn blended at 0.7 by the renderer (water gets its ripples).
	 */
	async liquid_material(info) {
		const shader = this.texture_dir + '/liquid_' + info.type;
		let index = this.materials.findIndex(m => m.shader === shader);
		if (index >= 0)
			return index;
		const rel = shader + '.png';
		let ok = false;
		if (info.texture_id) {
			try {
				const core = require('../../core');
				const BLPFile = require('../../casc/blp');
				const blp = new BLPFile(await core.view.casc.getFile(info.texture_id));
				const src = blp.toUInt8Array(0, 0b1111);
				const png = new PNGWriter(blp.width, blp.height);
				const px = png.getPixelData();
				for (let i = 0; i < blp.width * blp.height; i++) {
					for (let k = 0; k < 3; k++)
						px[i * 4 + k] = Math.min(255, Math.round(info.color[k] * 255 + src[i * 4 + k]));
					px[i * 4 + 3] = 255;
				}
				await fsp.mkdir(path.dirname(path.join(this.game, rel)), { recursive: true });
				await png.write(path.join(this.game, rel));
				this.files.push(rel);
				ok = true;
			} catch (e) {
				this.issue('liquid texture ' + info.texture_id + ' not read (' + e.message + ')');
			}
		}
		if (!ok) {
			const png = new PNGWriter(8, 8);
			const px = png.getPixelData();
			for (let i = 0; i < 64; i++) {
				for (let k = 0; k < 3; k++)
					px[i * 4 + k] = Math.round(Math.min(1, info.color[k]) * 255);
				px[i * 4 + 3] = 255;
			}
			await fsp.mkdir(path.dirname(path.join(this.game, rel)), { recursive: true });
			await png.write(path.join(this.game, rel));
			this.files.push(rel);
		}
		const stage = ['\t{', '\t\tmap ' + shader, '\t\tblendFunc GL_SRC_ALPHA GL_ONE_MINUS_SRC_ALPHA', '\t\trgbGen lightingDiffuse'];
		if (info.magma && (Math.abs(info.float0) > 0.001 || Math.abs(info.float1) > 0.001))
			stage.push('\t\ttcMod scroll ' + info.float0.toFixed(4) + ' ' + info.float1.toFixed(4));
		stage.push('\t}');
		const parms = info.category === 'magma' ? ['\tsurfaceparm nonsolid', '\tsurfaceparm lava'] : info.category === 'slime' ? ['\tsurfaceparm nonsolid', '\tsurfaceparm slime'] : ['\tsurfaceparm nonsolid', '\tsurfaceparm water'];
		this.extra_shaders.push([shader, '{', '\tqer_trans 0.7', ...parms, '\tsurfaceparm trans', '\tsurfaceparm nomarks', '\tcull none', ...stage, '}', ''].join('\n'));
		index = this.materials.length;
		this.materials.push({ shader, kind: 'liquid', flags: TWMAT_BLEND | (info.magma ? 0 : TWMAT_WATER) | (178 << 8) });
		return index;
	}

	/**
	 * The liquids of the kept tiles (MH2O, from each tile's root ADT in the game data), built as the map viewer
	 * builds them: a mesh per liquid kind per tile, and water volumes (rows of liquid cells) for the BSP writer.
	 */
	async build_liquids(tiles, to_game, stats) {
		const core = require('../../core');
		if (!core.view?.casc)
			return;
		const ADTLoader = require('../loaders/ADTLoader');
		const map_dir = path.basename(this.dir).toLowerCase();
		const S = UNITS_PER_YARD;
		const UNIT = (51200 / 3 / 32) / 16 / 8; // a liquid cell: a chunk is 8 x 8 cells
		let cells = 0;
		for (const tile of tiles) {
			const m = /^adt_(\d+)_(\d+)\.obj$/i.exec(tile);
			if (!m)
				continue;
			let root;
			try {
				root = new ADTLoader(await core.view.casc.getFileByName('world/maps/' + map_dir + '/' + map_dir + '_' + m[1] + '_' + m[2] + '.adt'));
				root.loadRoot();
			} catch (e) {
				continue;
			}
			if (!root.liquidChunks)
				continue;
			const parts = new Map(); // info -> { verts, indexes }
			for (let i = 0; i < 256; i++) {
				const chunk = root.liquidChunks[i];
				const pos = root.chunks?.[i]?.position;
				if (!chunk?.instances || !pos)
					continue;
				for (const inst of chunk.instances) {
					if (!inst || !inst.width || !inst.height)
						continue;
					const vw = inst.width + 1, vh = inst.height + 1;
					const heights = inst.vertexData?.height;
					if (!heights || heights.length < vw * vh)
						continue;
					const info = await this.liquid_info(inst.liquidType, inst.liquidObject);
					let part = parts.get(info);
					if (!part)
						parts.set(info, part = { verts: [], indexes: [] });
					const base = part.verts.length / 8;
					const has_uv = info.magma && inst.vertexData.uv;
					const g = [];
					for (let row = 0; row < vh; row++)
						for (let col = 0; col < vw; col++) {
							const idx = row * vw + col;
							const vx = pos[1] - (col + inst.xOffset) * UNIT, vy = heights[idx], vz = pos[0] - (row + inst.yOffset) * UNIT;
							const p = to_game([vx, -vz, vy]);
							g.push(p);
							let u, v;
							if (has_uv && inst.vertexData.uv[idx]) {
								u = inst.vertexData.uv[idx].x * 3 / 256;
								v = inst.vertexData.uv[idx].y * 3 / 256;
							} else {
								u = vx * 0.06;
								v = vz * 0.06;
								if (!info.magma) {
									const a = info.float1 * DEG, s = info.float0 || 1;
									[u, v] = [(u * Math.cos(a) - v * Math.sin(a)) * s, (u * Math.sin(a) + v * Math.cos(a)) * s];
								}
							}
							part.verts.push(p[0], p[1], p[2], 0, 0, 1, u, v);
						}
					// cells (the existence bitmap), and rows of cells as water volumes
					const has = (r, c) => {
						const q = r * inst.width + c;
						return !(inst.bitmap?.length > 0) || ((q >> 3) < inst.bitmap.length && (inst.bitmap[q >> 3] & (1 << (q & 7))));
					};
					for (let r = 0; r < inst.height; r++) {
						let run = -1;
						for (let c = 0; c <= inst.width; c++) {
							const on = c < inst.width && has(r, c);
							if (on) {
								const tl = base + r * vw + c, tr = tl + 1, bl = base + (r + 1) * vw + c, br = bl + 1;
								part.indexes.push(tl, tr, bl, tr, br, bl);
								cells++;
								if (run < 0)
									run = c;
							} else if (run >= 0) {
								if (info.category !== 'magma') {
									const pts = [g[r * vw + run], g[r * vw + c], g[(r + 1) * vw + run], g[(r + 1) * vw + c]];
									const top = Math.max(...pts.map(p => p[2]));
									this.water_boxes.push([
										[Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), top - WATER_DEPTH],
										[Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1])), top]
									]);
								}
								run = -1;
							}
						}
					}
				}
			}
			for (const [info, part] of parts) {
				if (part.indexes.length === 0)
					continue;
				const material = await this.liquid_material(info);
				const verts = new Float32Array(part.verts);
				const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
				for (let i = 0; i < verts.length; i += 8)
					for (let a = 0; a < 3; a++) {
						lo[a] = Math.min(lo[a], verts[i + a]);
						hi[a] = Math.max(hi[a], verts[i + a]);
					}
				const center = [0, 1, 2].map(a => (lo[a] + hi[a]) / 2);
				let radius = 0;
				for (let i = 0; i < verts.length; i += 8)
					radius = Math.max(radius, Math.hypot(verts[i] - center[0], verts[i + 1] - center[1], verts[i + 2] - center[2]));
				const index = this.meshes.length;
				this.meshes.push({ verts, indexes: new Uint32Array(part.indexes), subs: [{ material, first: 0, count: part.indexes.length }], center, radius, kind: 'liquid', file: tile });
				this.place(index, [1, 0, 0, 0, 1, 0, 0, 0, 1], 1, [0, 0, 0]);
				stats.liquidMeshes = (stats.liquidMeshes ?? 0) + 1;
			}
		}
		// rows with the same x extent and surface that touch in y become one volume
		const r = (v) => Math.round(v * 4) / 4;
		const groups = new Map();
		for (const b of this.water_boxes) {
			const k = r(b[0][0]) + ',' + r(b[1][0]) + ',' + r(b[1][2]);
			if (!groups.has(k))
				groups.set(k, []);
			groups.get(k).push(b);
		}
		const merged = [];
		for (const list of groups.values()) {
			list.sort((a, b) => a[0][1] - b[0][1]);
			let cur = null;
			for (const b of list) {
				if (cur && b[0][1] <= cur[1][1] + 0.5)
					cur[1][1] = Math.max(cur[1][1], b[1][1]);
				else
					merged.push(cur = [[...b[0]], [...b[1]]]);
			}
		}
		this.water_boxes = merged;
		stats.liquidCells = cells;
		stats.waterBoxes = this.water_boxes.length;
	}

	/** maps/<name>.tworld (version 2; docs: NicJK tools/naboo/docs/UPDATE_city_v2.md, reader rd-vulkan/tr_tworld.cpp) */
	async write_tworld() {
		const nm = this.materials.length, nmesh = this.meshes.length, ni = this.instances.length;
		let nsub = 0, nv = 0, nidx = 0;
		for (const m of this.meshes) {
			nsub += m.subs.length;
			nv += m.verts.length / 8;
			nidx += m.indexes.length;
		}
		const size = 112 + 80 * nm + 60 * nmesh + 16 * nsub + 68 * ni + 32 * nv + 4 * nidx;
		if (size >= 2 ** 31)
			throw new Error('the world file would be ' + Math.round(size / 1048576) + ' MB; the game reads at most 2 GB: export fewer tiles');
		const buf = Buffer.alloc(size);
		let o = 0;
		const u32 = (v) => { buf.writeUInt32LE(v >>> 0, o); o += 4; };
		const f32 = (v) => { buf.writeFloatLE(v, o); o += 4; };

		const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
		for (const inst of this.instances)
			for (let a = 0; a < 3; a++) {
				lo[a] = Math.min(lo[a], inst.center[a] - inst.radius);
				hi[a] = Math.max(hi[a], inst.center[a] + inst.radius);
			}
		this.bounds = { lo, hi };

		buf.write('TWLD', o, 'latin1'); o += 4;
		u32(2);
		[nm, nmesh, nsub, ni, nv, nidx].forEach(u32);
		lo.forEach(f32); hi.forEach(f32);
		f32(39.37);
		// WoW's light at the middle of the map (LightData, at the map viewer's time of day), else a plain day
		const L = this.light;
		const sun = L ? L.sun_dir : [0.5, 0.3, 0.81], sl = Math.hypot(...sun) || 1;
		sun.forEach(v => f32(v / sl));
		(L ? L.direct : [0.62, 0.57, 0.52]).forEach(f32); // sun colour
		(L ? L.ambient : [0.38, 0.4, 0.45]).forEach(f32); // ambient
		const rgb = (c) => (Math.round(Math.min(1, c[0]) * 255) << 16) | (Math.round(Math.min(1, c[1]) * 255) << 8) | Math.round(Math.min(1, c[2]) * 255);
		u32(L ? rgb(L.sky[0]) : 0x5a8ccc); u32(L ? rgb(L.sky[5]) : 0xc8d4e0); f32(0); f32(0); // sky colours for reflections; source origin

		for (const m of this.materials) {
			buf.write(m.shader.slice(0, 63), o, 'latin1');
			o += 64;
			(m.tint ?? [1, 1, 1]).forEach(f32);
			u32(m.flags ?? 0);
		}

		let fv = 0, fi = 0, fs_ = 0;
		for (const m of this.meshes) {
			const n = m.verts.length / 8;
			u32(fv); u32(n); u32(fi); u32(m.indexes.length);
			u32(1); u32(fs_); u32(0); u32(0); u32(m.subs.length); u32(0); u32(0);
			m.center.forEach(f32); f32(m.radius);
			fv += n; fi += m.indexes.length; fs_ += m.subs.length;
		}
		for (const m of this.meshes)
			for (const s of m.subs) {
				u32(s.material); u32(s.first); u32(s.count); u32(0);
			}
		for (const inst of this.instances) {
			u32(inst.mesh);
			inst.m.forEach(f32);
			inst.center.forEach(f32);
			f32(inst.radius);
		}
		for (const m of this.meshes)
			for (let i = 0; i < m.verts.length; i++)
				f32(m.verts[i]);
		for (const m of this.meshes)
			for (let i = 0; i < m.indexes.length; i++)
				u32(m.indexes[i]);
		if (o !== size)
			throw new Error('tworld size mismatch ' + o + ' / ' + size);
		await this.write('maps/' + this.name + '.tworld', buf);
	}

	async write_shaders() {
		const out = ['// ' + this.name + ' - made by wow.export from a World of Warcraft map (drawn by NicJK\'s tworld renderer)', ''];
		out.push(this.texture_dir + '/notexture', '{', '\t{', '\t\tmap $whiteimage', '\t\trgbGen lightingDiffuse', '\t}', '}', '');
		for (const [shader, { tex, blend }] of this.materials_tex ?? []) {
			// (blended surfaces: no depth write, so what is behind them still draws; glows are not lit)
			const stage = {
				key: ['\t\talphaFunc GE128', '\t\trgbGen lightingDiffuse'],
				blend: ['\t\tblendFunc GL_SRC_ALPHA GL_ONE_MINUS_SRC_ALPHA', '\t\trgbGen lightingDiffuse'],
				add: ['\t\tblendFunc GL_ONE GL_ONE', '\t\trgbGen identity'],
				mod: ['\t\tblendFunc GL_DST_COLOR GL_ZERO', '\t\trgbGen identity'],
				mod2x: ['\t\tblendFunc GL_DST_COLOR GL_SRC_COLOR', '\t\trgbGen identity']
			}[blend] ?? ['\t\trgbGen lightingDiffuse'];
			out.push(shader, '{', '\tcull none');
			if (blend === 'add' || blend === 'mod' || blend === 'mod2x')
				out.push('\tsurfaceparm nonsolid', '\tsurfaceparm trans');
			out.push('\t{', '\t\tmap ' + tex, ...stage, '\t}', '}', '');
		}
		out.push(...this.extra_shaders);
		// the map's own sky (write_sky: WoW's sky colours)
		out.push(this.sky_shader, '{', '\tsurfaceparm sky', '\tsurfaceparm noimpact', '\tsurfaceparm nolightmap', '\tskyParms ' + this.texture_dir + '/sky 512 -', '}', '');
		await this.write('shaders/' + this.name + '.shader', out.join('\n'));

		// the collision BSP's own shaders (textures/wowmap_sys/*: shared by every map made here)
		await this.write('shaders/wowmap_sys.shader', [
			'textures/wowmap_sys/col', '{', '\tsurfaceparm nodraw', '\tsurfaceparm nomarks', '\tsurfaceparm nolightmap', '}', '',
			'textures/wowmap_sys/collision', '{', '\tsurfaceparm nodraw', '\tsurfaceparm nomarks', '\tsurfaceparm nolightmap', '}', '',
			'textures/wowmap_sys/botclip', '{', '\tsurfaceparm nodraw', '\tsurfaceparm nonsolid', '\tsurfaceparm botclip', '}', '',
			'textures/wowmap_sys/trigger', '{', '\tsurfaceparm nodraw', '\tsurfaceparm nonsolid', '\tsurfaceparm trigger', '}', '',
			'textures/wowmap_sys/water', '{', '\tsurfaceparm nodraw', '\tsurfaceparm nonsolid', '\tsurfaceparm water', '}', '',
			'textures/wowmap_sys/sky', '{', '\tsurfaceparm sky', '\tsurfaceparm noimpact', '\tsurfaceparm nolightmap', '\tskyParms textures/wowmap_sys/env/sky 512 -', '}', ''
		].join('\n'));
	}

	/** World-space triangles of the ground and the buildings (game units), within the collision limit. */
	async write_collision() {
		const tris = [];
		for (const inst of this.instances) {
			const m = this.meshes[inst.mesh];
			if (!m.collide)
				continue;
			const M = inst.m;
			const w = (i) => {
				const x = m.verts[i * 8], y = m.verts[i * 8 + 1], z = m.verts[i * 8 + 2];
				return [M[0] * x + M[1] * y + M[2] * z + M[3], M[4] * x + M[5] * y + M[6] * z + M[7], M[8] * x + M[9] * y + M[10] * z + M[11]];
			};
			for (let t = 0; t + 2 < m.indexes.length; t += 3) {
				const a = w(m.indexes[t]), b = w(m.indexes[t + 1]), c = w(m.indexes[t + 2]);
				if ([a, b, c].some(p => p.some(v => Math.abs(v) > COLLISION_LIMIT)))
					continue;
				tris.push(a, b, c);
			}
		}
		// the doodads' own collision meshes
		let doodad_tris = 0;
		for (const { tris: src, m: M } of this.col_instances) {
			for (let i = 0; i + 8 < src.length; i += 9) {
				const p = [0, 3, 6].map(k => {
					const x = src[i + k], y = src[i + k + 1], z = src[i + k + 2];
					return [M[0] * x + M[1] * y + M[2] * z + M[3], M[4] * x + M[5] * y + M[6] * z + M[7], M[8] * x + M[9] * y + M[10] * z + M[11]];
				});
				if (p.some(q => q.some(v => Math.abs(v) > COLLISION_LIMIT)))
					continue;
				tris.push(p[0], p[1], p[2]);
				doodad_tris++;
			}
		}
		// water volumes (swimmable liquids) for the BSP writer: collision/water_boxes.npy, float32 (n, 2, 3)
		{
			const boxes = this.water_boxes.filter(b => b.every(p => p.every(v => Math.abs(v) <= COLLISION_LIMIT)));
			const n = boxes.length;
			let header = "{'descr': '<f4', 'fortran_order': False, 'shape': (" + n + ', 2, 3), }';
			header += ' '.repeat((64 - ((10 + header.length + 1) % 64)) % 64) + '\n';
			const npy = Buffer.alloc(10 + header.length + n * 24);
			npy.write('\x93NUMPY', 0, 'latin1');
			npy.writeUInt8(1, 6); npy.writeUInt8(0, 7);
			npy.writeUInt16LE(header.length, 8);
			npy.write(header, 10, 'latin1');
			let o = 10 + header.length;
			for (const b of boxes)
				for (const p of b)
					for (const v of p) {
						npy.writeFloatLE(v, o);
						o += 4;
					}
			await fsp.mkdir(path.join(this.dir, 'collision'), { recursive: true });
			await fsp.writeFile(path.join(this.dir, 'collision', 'water_boxes.npy'), npy);
		}
		const n = tris.length / 3;
		// .npy, float32 (n, 3, 3)
		let header = "{'descr': '<f4', 'fortran_order': False, 'shape': (" + n + ', 3, 3), }';
		const pad = 64 - ((10 + header.length + 1) % 64);
		header += ' '.repeat(pad % 64) + '\n';
		const npy = Buffer.alloc(10 + header.length + n * 36);
		npy.write('\x93NUMPY', 0, 'latin1');
		npy.writeUInt8(1, 6); npy.writeUInt8(0, 7);
		npy.writeUInt16LE(header.length, 8);
		npy.write(header, 10, 'latin1');
		let o = 10 + header.length;
		for (const p of tris)
			for (const v of p) {
				npy.writeFloatLE(v, o);
				o += 4;
			}
		await fsp.mkdir(path.join(this.dir, 'collision'), { recursive: true });
		await fsp.writeFile(path.join(this.dir, 'collision', 'collision_tris.npy'), npy);
		return { tris, report: { triangles: n, placedTriangles: doodad_tris, waterBoxes: this.water_boxes.length } };
	}

	/**
	 * Player starts on open floor (upward ground with nothing over it for 192 units), spread out, nearest the middle
	 * first; and the .map with the world settings that the BSP writer copies.
	 */
	async write_entities(col) {
		const tris = col.tris;
		const CELL = 512;
		const grid = new Map();
		const key = (x, y) => Math.floor(x / CELL) + ',' + Math.floor(y / CELL);
		for (let t = 0; t < tris.length; t += 3) {
			const a = tris[t], b = tris[t + 1], c = tris[t + 2];
			const x0 = Math.min(a[0], b[0], c[0]), x1 = Math.max(a[0], b[0], c[0]);
			const y0 = Math.min(a[1], b[1], c[1]), y1 = Math.max(a[1], b[1], c[1]);
			if (x1 - x0 > CELL * 8 || y1 - y0 > CELL * 8)
				continue;
			for (let gx = Math.floor(x0 / CELL); gx <= Math.floor(x1 / CELL); gx++)
				for (let gy = Math.floor(y0 / CELL); gy <= Math.floor(y1 / CELL); gy++) {
					const k = gx + ',' + gy;
					if (!grid.has(k))
						grid.set(k, []);
					grid.get(k).push(t);
				}
		}
		// heights of the triangles over a point, with their normals' z
		const hits = (x, y) => {
			const out = [];
			for (const t of grid.get(key(x, y)) ?? []) {
				const a = tris[t], b = tris[t + 1], c = tris[t + 2];
				const d = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
				if (Math.abs(d) < 1e-9)
					continue;
				const l1 = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (y - c[1])) / d;
				const l2 = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (y - c[1])) / d;
				const l3 = 1 - l1 - l2;
				if (l1 < 0 || l2 < 0 || l3 < 0)
					continue;
				const z = l1 * a[2] + l2 * b[2] + l3 * c[2];
				const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
				const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
				out.push({ z, up: Math.abs(nz) / (Math.hypot(nx, ny, nz) || 1) });
			}
			return out;
		};
		// doodads (not solid: bushes, trees, rocks, crates) a start must stay out of: their bounding spheres
		const props = new Map();
		for (const inst of this.instances) {
			if (this.meshes[inst.mesh].kind !== 'm2' || inst.radius < 12)
				continue;
			const r = inst.radius + 32;
			for (let gx = Math.floor((inst.center[0] - r) / CELL); gx <= Math.floor((inst.center[0] + r) / CELL); gx++)
				for (let gy = Math.floor((inst.center[1] - r) / CELL); gy <= Math.floor((inst.center[1] + r) / CELL); gy++) {
					const k = gx + ',' + gy;
					if (!props.has(k))
						props.set(k, []);
					props.get(k).push(inst);
				}
		}
		const in_prop = (x, y, z) => (props.get(key(x, y)) ?? []).some(inst => Math.hypot(inst.center[0] - x, inst.center[1] - y) < inst.radius * 0.8 + 32
			&& inst.center[2] - inst.radius < z + 80 && inst.center[2] + inst.radius > z);
		const { lo, hi } = this.bounds;
		const span = Math.max(hi[0] - lo[0], hi[1] - lo[1]);
		const step = Math.max(128, Math.round(span / 160));
		const cands = [];
		for (let x = Math.max(lo[0], -COLLISION_LIMIT + 512); x < Math.min(hi[0], COLLISION_LIMIT - 512); x += step)
			for (let y = Math.max(lo[1], -COLLISION_LIMIT + 512); y < Math.min(hi[1], COLLISION_LIMIT - 512); y += step) {
				const h = hits(x, y).sort((p, q) => q.z - p.z);
				if (h.length === 0)
					continue;
				// the top surface: walkable, with open sky above it
				const top = h[0];
				if (top.up < 0.8)
					continue;
				// (the same floor 48 units around, so not on a ledge)
				const flat = [[48, 0], [-48, 0], [0, 48], [0, -48]].every(([dx, dy]) => {
					const h2 = hits(x + dx, y + dy).sort((p, q) => q.z - p.z);
					return h2.length > 0 && Math.abs(h2[0].z - top.z) < 24;
				});
				const wet = this.water_boxes.some(b => x >= b[0][0] && x <= b[1][0] && y >= b[0][1] && y <= b[1][1] && top.z < b[1][2] + 16 && top.z > b[0][2]);
				if (flat && !wet && !in_prop(x, y, top.z))
					cands.push([x, y, top.z]);
			}
		cands.sort((a, b) => Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1]));
		const spawns = [];
		for (const c of cands) {
			if (spawns.length >= 32)
				break;
			if (spawns.every(s => Math.hypot(s[0] - c[0], s[1] - c[1]) >= 256))
				spawns.push(c);
		}
		if (spawns.length === 0)
			this.issue('no open floor found for player starts');
		col.spawns = spawns;
		const ents = ['{\n"classname" "worldspawn"\n"message" "' + this.title.replace(/"/g, '') + '"\n"_blocksize" "1024 1024 0"\n"distanceCull" "60000"\n}\n'];
		spawns.forEach((s, i) => {
			const yaw = Math.round(Math.atan2(-s[1], -s[0]) / DEG);
			ents.push('{\n"classname" "' + (i === 0 ? 'info_player_start' : 'info_player_deathmatch') + '"\n"origin" "' + Math.round(s[0]) + ' ' + Math.round(s[1]) + ' ' + Math.round(s[2] + 25) + '"\n"angle" "' + yaw + '"\n}\n');
		});
		await fsp.mkdir(path.join(this.dir, 'maps'), { recursive: true });
		await fsp.writeFile(path.join(this.dir, 'maps', this.name + '.map'), '// ' + this.name + ' - made by wow.export (entities only: the BSP writer copies them)\n' + ents.join(''));
	}

	/** A plain daylight sky box (six faces, a gradient from the zenith colour to the horizon). */
	async write_sky() {
		const W = 256;
		// the map viewer's sky dome (SkyRenderer): WoW's six sky colours (top, middle, band 1, band 2, smog, fog) at
		// these elevations, blended in between; below the horizon the fog colour. Without WoW's light, a plain day.
		const sky = this.light?.sky ?? [[90, 140, 204], [110, 158, 214], [140, 175, 218], [165, 190, 220], [185, 202, 222], [200, 212, 224]].map(c => c.map(v => v / 255));
		const stops = [[90, sky[0]], [70, sky[0]], [40, sky[1]], [20, sky[2]], [8, sky[3]], [2, sky[4]], [-2.86, sky[5]]];
		const at = (elev) => {
			if (elev >= 90)
				return sky[0];
			for (let s = 0; s + 1 < stops.length; s++) {
				const [e0, c0] = stops[s], [e1, c1] = stops[s + 1];
				if (elev <= e0 && elev >= e1) {
					const t = (e0 - elev) / (e0 - e1);
					return [0, 1, 2].map(k => c0[k] + (c1[k] - c0[k]) * t);
				}
			}
			return sky[5];
		};
		for (const face of ['rt', 'lf', 'bk', 'ft', 'up', 'dn']) {
			const png = new PNGWriter(W, W);
			const px = png.getPixelData();
			for (let y = 0; y < W; y++)
				for (let x = 0; x < W; x++) {
					// elevation of the pixel's direction: the side faces run from +45 degrees at the top to -45 at the
					// bottom in their middle column; the top and bottom faces are around the zenith and the nadir
					const a = (2 * x + 1) / W - 1, b = (2 * y + 1) / W - 1;
					const elev = face === 'up' ? Math.atan2(1, Math.hypot(a, b)) / DEG : face === 'dn' ? -Math.atan2(1, Math.hypot(a, b)) / DEG : Math.atan2(-b, Math.hypot(1, a)) / DEG;
					const c = at(elev).map(v => Math.round(Math.min(1, Math.max(0, v)) * 255));
					const i = (y * W + x) * 4;
					px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; px[i + 3] = 255;
				}
			const rel = this.texture_dir + '/sky_' + face + '.png';
			await fsp.mkdir(path.dirname(path.join(this.game, rel)), { recursive: true });
			await png.write(path.join(this.game, rel));
			this.files.push(rel);
		}
	}

	/** The collision BSP (NicJK's writer, a copy in the tools folder): maps/<name>.bsp in the game folder. */
	async compile() {
		if (!this.tools)
			throw new Error('the folder of write_collision_bsp_wow.py is not set');
		const out = path.join(this.game, 'maps', this.name + '.bsp');
		const args = [path.join(this.tools, 'write_collision_bsp_wow.py'), this.dir, this.name, '--mapdir', path.join(this.dir, 'maps'), '--out', out, '--sky', this.sky_shader];
		await new Promise((resolve, reject) => {
			const proc = spawn(this.python, args, { windowsHide: true });
			let tail = '';
			const on = (d) => tail = (tail + d.toString()).slice(-4000);
			proc.stdout.on('data', on);
			proc.stderr.on('data', on);
			proc.on('error', reject);
			proc.on('close', (code) => code === 0 ? resolve() : reject(new Error('collision BSP writer failed (' + code + '): ' + tail)));
		});
		this.files.push('maps/' + this.name + '.bsp');
		return out;
	}
}

module.exports = JATWorldBuilder;
