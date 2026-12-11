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
		this.texture_dir = 'textures/wow/' + this.name.replace(/^wow_/, '');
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
	async material_for(file, kind) {
		const key = (file ?? '') + '|' + kind;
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
				shader = tex + (kind === 'm2' ? '_c' : '');
				this.materials_tex = this.materials_tex ?? new Map();
				this.materials_tex.set(shader, { tex, kind });
			} catch (e) {
				this.issue('texture not found: ' + path.relative(this.dir, file));
			}
		}

		let index = this.materials.findIndex(m => m.shader === shader);
		if (index < 0) {
			index = this.materials.length;
			this.materials.push({ shader, kind });
		}
		this.material_index.set(key, index);
		return index;
	}

	/**
	 * One OBJ as a mesh: corners welded into vertices, triangles grouped by material.
	 * @param {function} place (x, y, z of the OBJ, Y-up) -> mesh-local position (game units)
	 * @param {function} turn normal -> mesh-local normal
	 */
	async mesh_for(file, kind, place, turn, key = file.toLowerCase() + '|' + kind) {
		if (this.mesh_of.has(key))
			return this.mesh_of.get(key);

		let index = -1;
		try {
			const obj = await read_obj(file);
			const mtl = obj.mtllib ? await read_mtl(path.resolve(path.dirname(file), obj.mtllib)) : new Map();
			const verts = [], indexes = [], subs = [];
			const weld = new Map();
			const P = new Map(), N = new Map();
			const pos_of = (i) => { let p = P.get(i); if (!p) P.set(i, p = place(obj.positions[i * 3], obj.positions[i * 3 + 1], obj.positions[i * 3 + 2])); return p; };
			const nrm_of = (i) => { let n = N.get(i); if (!n) { n = turn([obj.normals[i * 3], obj.normals[i * 3 + 1], obj.normals[i * 3 + 2]]); const l = Math.hypot(...n) || 1; N.set(i, n = n.map(v => v / l)); } return n; };
			const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
			for (const [material, corners] of obj.groups) {
				if (corners.length === 0)
					continue;
				const mat = await this.material_for(mtl.get(material) ?? null, kind);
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
			const mesh = await this.mesh_for(path.join(this.dir, tile), 'terrain', (x, y, z) => to_game([x, -z, y]), (n) => [n[0], -n[2], n[1]]);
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
				if (type === 'wmo')
					this.meshes[mesh].collide = true;
				const s = parseFloat(row.ScaleFactor) || 1;
				const yards = [MAX_SIZE - parseFloat(row.PositionX), -(MAX_SIZE - parseFloat(row.PositionZ)), parseFloat(row.PositionY)];
				const origin = to_game(yards);
				const rot = angles_matrix(parseFloat(row.RotationX) || 0, 90 + (parseFloat(row.RotationY) || 0), parseFloat(row.RotationZ) || 0);
				this.place(mesh, rot, s, origin);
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
						this.place(dmesh, mul3(mul3(rot, rd), RX_NEG90), s * ds, [origin[0] + local[0], origin[1] + local[1], origin[2] + local[2]]);
						stats.doodadsInWmo++;
					}
				}
			}
		}
		stats.uniqueModels = this.meshes.length - stats.tiles;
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
		const sun = [0.5, 0.3, 0.81], sl = Math.hypot(...sun);
		sun.forEach(v => f32(v / sl));
		[0.62, 0.57, 0.52].forEach(f32); // sun colour
		[0.38, 0.4, 0.45].forEach(f32); // ambient
		u32(0x5a8ccc); u32(0xc8d4e0); f32(0); f32(0); // sky colours for reflections; source origin

		for (const m of this.materials) {
			buf.write(m.shader.slice(0, 63), o, 'latin1');
			o += 64;
			f32(1); f32(1); f32(1);
			u32(0);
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
		for (const [shader, { tex, kind }] of this.materials_tex ?? []) {
			out.push(shader, '{', '\tcull none', '\t{', '\t\tmap ' + tex);
			if (kind === 'm2')
				out.push('\t\talphaFunc GE128');
			out.push('\t\trgbGen lightingDiffuse', '\t}', '}', '');
		}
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
		return { tris, report: { triangles: n } };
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
				if (flat && !in_prop(x, y, top.z))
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
		const zen = [90, 140, 204], hor = [200, 212, 224];
		for (const face of ['rt', 'lf', 'bk', 'ft', 'up', 'dn']) {
			const png = new PNGWriter(W, W);
			const px = png.getPixelData();
			for (let y = 0; y < W; y++)
				for (let x = 0; x < W; x++) {
					const t = face === 'up' ? 1 : face === 'dn' ? 0 : Math.max(0, 1 - y / (W * 0.55));
					const c = [0, 1, 2].map(k => Math.round(hor[k] + (zen[k] - hor[k]) * t));
					const i = (y * W + x) * 4;
					px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; px[i + 3] = 255;
				}
			const rel = 'textures/wowmap_sys/env/sky_' + face + '.png';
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
		const args = [path.join(this.tools, 'write_collision_bsp_wow.py'), this.dir, this.name, '--mapdir', path.join(this.dir, 'maps'), '--out', out];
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
