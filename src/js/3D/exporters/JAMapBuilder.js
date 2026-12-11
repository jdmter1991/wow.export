/*!
	wowexport (https://github.com/Kruithne/wow.export)
	License: MIT
 */

// Builds a Jedi Academy map source from a wow.export map export (OBJ tiles with
// their ModelPlacementInformation.csv files and the exported WMO / M2 models).
//
// Output, laid out like a game folder (<out>/base/...):
//   maps/<name>.map                 entities: worldspawn hull, player starts, one misc_model per tile and per placed object
//   models/map_objects/<name>/...   the tiles and the models as OBJ in game units, their materials renamed to shaders
//   textures/<name>/...             the textures the models use
//   shaders/<name>.shader           one shader per texture, plus the sky and the hull shader
//   shaders/shaderlist.txt          for the map compiler
//   <name>_report.json              what was placed and what was left out
//
// The .map is compiled with a q3map2-family compiler (Duracrete), which bakes the
// models into the map. This module has no dependency on the rest of the app so it
// can also be run from the command line:
//   bun JAMapBuilder.js <export folder> <map name> [--scale 30] [--compiler path/to/duracrete.exe] [--solid-doodads]

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');

const MAX_SIZE = 51200 / 3; // half the width of the WoW world, in yards
const WORLD_LIMIT = 65000; // game units from the origin a map may reach
const DEG = Math.PI / 180;

const slug = (s, max = 40) => (s.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, max) || 'x');
const fmt = (v) => {
	const s = (Math.round(v * 1000) / 1000).toString();
	return s === '-0' ? '0' : s;
};

/**
 * Read an OBJ file (triangles and quads), grouped by material.
 * @returns {{ positions: number[], uvs: number[], normals: number[], groups: Map<string, number[][]>, mtllib: string|null }}
 *   groups: material -> list of corners [v, vt, vn] (0-based, -1 when absent), three per triangle
 */
const read_obj = async (file) => {
	const text = await fsp.readFile(file, 'utf8');
	const positions = [], uvs = [], normals = [];
	const groups = new Map();
	let current = null;
	let mtllib = null;

	const corner = (token) => {
		const parts = token.split('/');
		const v = parseInt(parts[0], 10);
		const vt = parts[1] ? parseInt(parts[1], 10) : 0;
		const vn = parts[2] ? parseInt(parts[2], 10) : 0;
		return [
			v > 0 ? v - 1 : positions.length / 3 + v,
			vt === 0 ? -1 : (vt > 0 ? vt - 1 : uvs.length / 2 + vt),
			vn === 0 ? -1 : (vn > 0 ? vn - 1 : normals.length / 3 + vn)
		];
	};

	let start = 0;
	while (start < text.length) {
		let end = text.indexOf('\n', start);
		if (end === -1)
			end = text.length;

		const line = text.charCodeAt(end - 1) === 13 ? text.slice(start, end - 1) : text.slice(start, end);
		start = end + 1;

		if (line.startsWith('v ')) {
			const p = line.split(' ');
			positions.push(+p[1], +p[2], +p[3]);
		} else if (line.startsWith('vt ')) {
			const p = line.split(' ');
			uvs.push(+p[1], +p[2]);
		} else if (line.startsWith('vn ')) {
			const p = line.split(' ');
			normals.push(+p[1], +p[2], +p[3]);
		} else if (line.startsWith('f ')) {
			const p = line.trim().split(/\s+/);
			if (current === null) {
				current = [];
				groups.set('', current);
			}

			const first = corner(p[1]);
			for (let i = 2; i + 1 < p.length; i++)
				current.push(first, corner(p[i]), corner(p[i + 1]));
		} else if (line.startsWith('usemtl ')) {
			const name = line.slice(7).trim();
			current = groups.get(name);
			if (current === undefined) {
				current = [];
				groups.set(name, current);
			}
		} else if (line.startsWith('mtllib ')) {
			mtllib = line.slice(7).trim();
		}
	}

	return { positions, uvs, normals, groups, mtllib };
};

/**
 * Material name -> texture file (absolute) of an MTL file.
 */
const read_mtl = async (file) => {
	const out = new Map();
	let text;
	try {
		text = await fsp.readFile(file, 'utf8');
	} catch (e) {
		return out;
	}

	let name = null;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (line.startsWith('newmtl '))
			name = line.slice(7).trim();
		else if (line.startsWith('map_Kd ') && name !== null)
			out.set(name, path.resolve(path.dirname(file), line.slice(7).trim()));
	}

	return out;
};

const read_csv = async (file) => {
	const text = await fsp.readFile(file, 'utf8');
	const lines = text.split(/\r?\n/).filter(l => l.length > 0);
	if (lines.length === 0)
		return [];

	const sep = lines[0].includes(';') ? ';' : ',';
	const head = lines[0].split(sep);
	return lines.slice(1).map(l => {
		const cells = l.split(sep);
		const row = {};
		head.forEach((h, i) => row[h] = cells[i]);
		return row;
	});
};

/**
 * Rotation matrix Rz(yaw) * Ry(pitch) * Rx(roll) (the game's angles), degrees, row-major 3x3.
 */
const angles_matrix = (pitch, yaw, roll) => {
	const cp = Math.cos(pitch * DEG), sp = Math.sin(pitch * DEG);
	const cy = Math.cos(yaw * DEG), sy = Math.sin(yaw * DEG);
	const cr = Math.cos(roll * DEG), sr = Math.sin(roll * DEG);
	return [
		cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr,
		sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr,
		-sp, cp * sr, cp * cr
	];
};

class JAMapBuilder {
	/**
	 * @param {string} export_dir folder of the wow.export map export
	 * @param {string} name map name (file name of the .map)
	 * @param {object} opts { scale, out, solidDoodads, log }
	 */
	constructor(export_dir, name, opts = {}) {
		this.dir = path.resolve(export_dir);
		this.name = slug(name, 24);
		this.scale = opts.scale ?? 30;
		this.out = path.resolve(opts.out ?? path.join(export_dir, this.name + '_ja'));
		this.base = path.join(this.out, 'base');
		this.solid_doodads = opts.solidDoodads ?? false;
		this.log = opts.log ?? (() => {});
		this.issues = [];
		this.shaders = new Map(); // shader name -> { texture, kind }
		this.textures = new Map(); // source file -> game path without extension
		this.models = new Map(); // source OBJ -> { model, mins, maxs, triangles }
		this.files = [];
		this.model_dir = 'models/map_objects/' + this.name;
		this.texture_dir = 'textures/' + this.name;
	}

	issue(text) {
		if (!this.issues.includes(text))
			this.issues.push(text);

		this.log('JA map: ' + text);
	}

	async write(rel, data) {
		const full = path.join(this.base, rel);
		await fsp.mkdir(path.dirname(full), { recursive: true });
		await fsp.writeFile(full, data);
		this.files.push(rel);
	}

	/**
	 * Copy a texture into the map's texture folder once; returns its shader name.
	 * @param {string} kind terrain, wmo or m2 (decides how the shader treats alpha)
	 */
	async shader_for_texture(file, kind) {
		const key = file.toLowerCase() + '|' + kind;
		if (this.textures.has(key))
			return this.textures.get(key);

		let shader = null;
		try {
			await fsp.access(file);
			let base = slug(path.basename(file, path.extname(file)), 34);
			const taken = new Set(this.textures.values());
			let name = this.texture_dir + '/' + base;
			let n = 1;
			while (taken.has(name) || this.shaders.has(name))
				name = this.texture_dir + '/' + base.slice(0, 30) + '_' + (n++);

			const rel = name + path.extname(file).toLowerCase();
			const full = path.join(this.base, rel);
			await fsp.mkdir(path.dirname(full), { recursive: true });
			await fsp.copyFile(file, full);
			this.files.push(rel);
			this.shaders.set(name, { texture: name, kind });
			shader = name;
		} catch (e) {
			this.issue('texture not found: ' + path.relative(this.dir, file));
		}

		this.textures.set(key, shader);
		return shader;
	}

	/**
	 * Convert one OBJ into a game model.
	 * @param {string} file source OBJ
	 * @param {string} kind terrain, wmo or m2
	 * @param {function} to_game (x, y, z of the OBJ) -> game position
	 * @returns {object|null} { model, mins, maxs, triangles }
	 */
	async convert_model(file, kind, to_game) {
		const key = file.toLowerCase();
		if (this.models.has(key))
			return this.models.get(key);

		let result = null;
		try {
			const obj = await read_obj(file);
			const mtl = obj.mtllib ? await read_mtl(path.resolve(path.dirname(file), obj.mtllib)) : new Map();

			// game-space positions
			const count = obj.positions.length / 3;
			const pos = new Float64Array(count * 3);
			const mins = [Infinity, Infinity, Infinity], maxs = [-Infinity, -Infinity, -Infinity];
			for (let i = 0; i < count; i++) {
				const g = to_game(obj.positions[i * 3], obj.positions[i * 3 + 1], obj.positions[i * 3 + 2]);
				for (let k = 0; k < 3; k++) {
					pos[i * 3 + k] = g[k];
					mins[k] = Math.min(mins[k], g[k]);
					maxs[k] = Math.max(maxs[k], g[k]);
				}
			}

			const normal_count = obj.normals.length / 3;
			const nrm = new Float64Array(normal_count * 3);
			const origin = to_game(0, 0, 0);
			for (let i = 0; i < normal_count; i++) {
				const g = to_game(obj.normals[i * 3], obj.normals[i * 3 + 1], obj.normals[i * 3 + 2]);
				const x = g[0] - origin[0], y = g[1] - origin[1], z = g[2] - origin[2];
				const len = Math.hypot(x, y, z) || 1;
				nrm[i * 3] = x / len;
				nrm[i * 3 + 1] = y / len;
				nrm[i * 3 + 2] = z / len;
			}

			// the compiler wants faces anticlockwise from the front: compare with the normals
			let agreement = 0, triangles = 0;
			for (const corners of obj.groups.values()) {
				for (let t = 0; t + 2 < corners.length; t += 3) {
					const a = corners[t][0] * 3, b = corners[t + 1][0] * 3, c = corners[t + 2][0] * 3;
					const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
					const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
					const n = corners[t][2];
					triangles++;
					if (n >= 0)
						agreement += Math.sign((uy * vz - uz * vy) * nrm[n * 3] + (uz * vx - ux * vz) * nrm[n * 3 + 1] + (ux * vy - uy * vx) * nrm[n * 3 + 2]);
					else if (kind === 'terrain')
						agreement += Math.sign(ux * vy - uy * vx); // terrain faces up
				}
			}

			const flip = agreement < 0;

			// written Y-up, as the compiler reads OBJ files: (x, z, -y) of the game position
			const lines = ['# made by wow.export from World of Warcraft'];
			for (let i = 0; i < count; i++)
				lines.push('v ' + fmt(pos[i * 3]) + ' ' + fmt(pos[i * 3 + 2]) + ' ' + fmt(-pos[i * 3 + 1]));

			for (let i = 0; i < obj.uvs.length; i += 2)
				lines.push('vt ' + obj.uvs[i].toFixed(5) + ' ' + obj.uvs[i + 1].toFixed(5));

			for (let i = 0; i < normal_count; i++)
				lines.push('vn ' + nrm[i * 3].toFixed(4) + ' ' + nrm[i * 3 + 2].toFixed(4) + ' ' + (-nrm[i * 3 + 1]).toFixed(4));

			let g = 0;
			const used_shaders = new Set();
			for (const [material, corners] of obj.groups) {
				if (corners.length === 0)
					continue;

				const tex = mtl.get(material);
				let shader = tex ? await this.shader_for_texture(tex, kind) : null;
				if (shader === null) {
					shader = this.texture_dir + '/notexture';
					if (!tex)
						this.issue(path.basename(file) + ': material ' + (material || '(none)') + ' has no texture');
				}

				used_shaders.add(shader);
				lines.push('g part' + (g++), 'usemtl ' + shader);
				const ref = (c) => (c[0] + 1) + '/' + (c[1] >= 0 ? c[1] + 1 : '') + (c[2] >= 0 ? '/' + (c[2] + 1) : '');
				for (let t = 0; t + 2 < corners.length; t += 3) {
					if (flip)
						lines.push('f ' + ref(corners[t]) + ' ' + ref(corners[t + 2]) + ' ' + ref(corners[t + 1]));
					else
						lines.push('f ' + ref(corners[t]) + ' ' + ref(corners[t + 1]) + ' ' + ref(corners[t + 2]));
				}
			}

			let base = slug(path.basename(file, '.obj'), 40);
			const taken = new Set([...this.models.values()].filter(Boolean).map(m => m.model));
			let model = this.model_dir + '/' + base + '.obj';
			let n = 1;
			while (taken.has(model))
				model = this.model_dir + '/' + base.slice(0, 36) + '_' + (n++) + '.obj';

			// the compiler's OBJ reader wants every material named in the .mtl
			lines.splice(1, 0, 'mtllib ' + path.posix.basename(model).replace(/\.obj$/, '.mtl'));
			await this.write(model, lines.join('\n') + '\n');
			await this.write(model.replace(/\.obj$/, '.mtl'), '# made by wow.export\n' + [...used_shaders].map(m => 'newmtl ' + m + '\nKd 1 1 1\n').join('\n'));
			result = { model, mins, maxs, triangles, flipped: flip };
		} catch (e) {
			this.issue('model not converted: ' + path.relative(this.dir, file) + ' (' + e.message + ')');
		}

		this.models.set(key, result);
		return result;
	}

	shader_text() {
		const out = ['// ' + this.name + ' - made by wow.export from a World of Warcraft map', ''];
		const sky = this.texture_dir + '/sky';
		out.push(sky, '{', '\tqer_editorimage textures/system/caulk', '\tsurfaceparm sky', '\tsurfaceparm noimpact', '\tsurfaceparm nolightmap', '\tsurfaceparm nomarks',
			'\tq3map_sun 1 0.95 0.85 180 60 55', '\tq3map_surfacelight 60', '\tskyParms - 512 -', '}', '');

		out.push(this.texture_dir + '/hull', '{', '\tsurfaceparm nodraw', '\tsurfaceparm nolightmap', '\tsurfaceparm nomarks', '}', '');
		out.push(this.texture_dir + '/notexture', '{', '\tsurfaceparm nolightmap', '\t{', '\t\tmap $whiteimage', '\t\trgbGen vertex', '\t}', '}', '');

		for (const [name, sh] of this.shaders) {
			out.push(name, '{', '\tqer_editorimage ' + sh.texture, '\tsurfaceparm nolightmap');
			if (sh.kind === 'm2')
				out.push('\tsurfaceparm alphashadow', '\tcull disable');

			out.push('\t{', '\t\tmap ' + sh.texture);
			// doodad textures cut out by their alpha (opaque ones have none, so nothing changes for them)
			if (sh.kind === 'm2')
				out.push('\t\talphaFunc GE128', '\t\tdepthWrite');

			out.push('\t\trgbGen vertex', '\t}', '}', '');
		}

		return out.join('\n');
	}

	/**
	 * Build the map source.
	 * @returns {object} the report
	 */
	async build() {
		const scale = this.scale;
		const entries = await fsp.readdir(this.dir);
		const tiles = entries.filter(f => /^adt_\d+_\d+\.obj$/i.test(f)).sort();
		if (tiles.length === 0)
			throw new Error('No map tiles (adt_X_Y.obj) in ' + this.dir + '. Export the map tiles as OBJ first.');

		// centre: middle of the tiles' extent (a first pass over the terrain vertices)
		const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
		const terrain = [];
		for (const tile of tiles) {
			const obj = await read_obj(path.join(this.dir, tile));
			for (let i = 0; i < obj.positions.length; i += 3) {
				// OBJ is Y-up: (x, y, z) -> (x, -z, y)
				const g = [obj.positions[i], -obj.positions[i + 2], obj.positions[i + 1]];
				for (let k = 0; k < 3; k++) {
					lo[k] = Math.min(lo[k], g[k]);
					hi[k] = Math.max(hi[k], g[k]);
				}
			}

			terrain.push(tile);
		}

		const centre = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
		this.centre = centre;
		const world = (x, y, z) => [(x - centre[0]) * scale, (y - centre[1]) * scale, (z - centre[2]) * scale];

		const mins = [Infinity, Infinity, Infinity], maxs = [-Infinity, -Infinity, -Infinity];
		const grow = (p) => {
			for (let k = 0; k < 3; k++) {
				mins[k] = Math.min(mins[k], p[k]);
				maxs[k] = Math.max(maxs[k], p[k]);
			}
		};

		const ents = [];
		let terrain_top = -Infinity;
		const stats = { tiles: 0, terrainTriangles: 0, wmo: 0, m2: 0, uniqueModels: 0, skipped: {} };
		const skip = (why) => stats.skipped[why] = (stats.skipped[why] ?? 0) + 1;

		// terrain: one solid model per tile, already in world position
		for (const tile of terrain) {
			const m = await this.convert_model(path.join(this.dir, tile), 'terrain', (x, y, z) => world(x, -z, y));
			if (m === null)
				continue;

			grow(m.mins);
			grow(m.maxs);
			terrain_top = Math.max(terrain_top, m.maxs[2]);
			stats.tiles++;
			stats.terrainTriangles += m.triangles;
			ents.push('{\n"classname" "misc_model"\n"model" "' + m.model + '"\n"origin" "0 0 0"\n"spawnflags" "2"\n}\n');
		}

		// placed objects
		const seen_ids = new Set();
		for (const csv_file of entries.filter(f => /^adt_\d+_\d+_ModelPlacementInformation\.csv$/i.test(f)).sort()) {
			const rows = await read_csv(path.join(this.dir, csv_file));
			for (const row of rows) {
				const type = (row.Type ?? '').toLowerCase();
				if (type !== 'wmo' && type !== 'm2') {
					skip('type ' + (type || 'unknown') + ' (game objects are placed with a different rotation; not converted yet)');
					continue;
				}

				// objects on tile borders are listed by both tiles
				const id = type + ':' + row.ModelId;
				if (row.ModelId && row.ModelId !== '0') {
					if (seen_ids.has(id))
						continue;

					seen_ids.add(id);
				}

				const file = path.resolve(this.dir, row.ModelFile);
				const m = await this.convert_model(file, type, (x, y, z) => [x * scale, -z * scale, y * scale]);
				if (m === null) {
					skip('model file missing or unreadable');
					continue;
				}

				const s = parseFloat(row.ScaleFactor) || 1;
				const origin = world(MAX_SIZE - parseFloat(row.PositionX), -(MAX_SIZE - parseFloat(row.PositionZ)), parseFloat(row.PositionY));
				const pitch = parseFloat(row.RotationX) || 0, yaw = 90 + (parseFloat(row.RotationY) || 0), roll = parseFloat(row.RotationZ) || 0;

				// extent, for the hull
				const r = angles_matrix(pitch, yaw, roll);
				for (let c = 0; c < 8; c++) {
					const x = (c & 1 ? m.maxs[0] : m.mins[0]) * s, y = (c & 2 ? m.maxs[1] : m.mins[1]) * s, z = (c & 4 ? m.maxs[2] : m.mins[2]) * s;
					grow([origin[0] + r[0] * x + r[1] * y + r[2] * z, origin[1] + r[3] * x + r[4] * y + r[5] * z, origin[2] + r[6] * x + r[7] * y + r[8] * z]);
				}

				const solid = type === 'wmo' || this.solid_doodads;
				ents.push('{\n"classname" "misc_model"\n"model" "' + m.model + '"\n"origin" "' + origin.map(fmt).join(' ') + '"\n"angles" "' + fmt(pitch) + ' ' + fmt(yaw) + ' ' + fmt(roll) + '"\n'
					+ (Math.abs(s - 1) > 1e-4 ? '"modelscale" "' + fmt(s) + '"\n' : '') + (solid ? '"spawnflags" "2"\n' : '') + '}\n');
				stats[type]++;
			}
		}

		stats.uniqueModels = [...this.models.values()].filter(Boolean).length;
		if (!this.solid_doodads && stats.m2 > 0)
			this.issue(stats.m2 + ' doodads (M2) are drawn but not solid; buildings (WMO) and the ground are solid');

		this.issue('liquids, fog, map lights and sounds of the WoW map are not converted; the sky is a plain colour with one sun');

		// hull: a closed box of sky around everything
		const pad = 256;
		const h_lo = mins.map(v => Math.floor(v - pad)), h_hi = maxs.map(v => Math.ceil(v + pad));
		h_hi[2] += 2048;
		for (let k = 0; k < 3; k++) {
			if (h_lo[k] < -WORLD_LIMIT || h_hi[k] > WORLD_LIMIT)
				throw new Error('The map is ' + Math.round(h_hi[k] - h_lo[k]) + ' game units wide, more than the ' + (WORLD_LIMIT * 2) + ' the game allows. Export fewer tiles or use a smaller scale (now ' + scale + ').');
		}

		const sky = this.name + '/sky', hull = this.name + '/hull';
		const box = (lo3, hi3, inner_face) => {
			// six planes, each given by three points, clockwise seen from outside
			const [x0, y0, z0] = lo3, [x1, y1, z1] = hi3;
			const faces = [
				[[x0, y0, z0], [x0, y1, z0], [x0, y0, z1]], // -x
				[[x1, y0, z0], [x1, y0, z1], [x1, y1, z0]], // +x
				[[x0, y0, z0], [x0, y0, z1], [x1, y0, z0]], // -y
				[[x0, y1, z0], [x1, y1, z0], [x0, y1, z1]], // +y
				[[x0, y0, z0], [x1, y0, z0], [x0, y1, z0]], // -z
				[[x0, y0, z1], [x0, y1, z1], [x1, y0, z1]] // +z
			];

			return '{\n' + faces.map((f, i) => f.map(p => '( ' + p.join(' ') + ' )').join(' ') + ' ' + (i === inner_face ? sky : hull) + ' 0 0 0 0.5 0.5 0 0 0').join('\n') + '\n}\n';
		};

		const t = 64;
		const brushes = [
			box([h_lo[0] - t, h_lo[1] - t, h_lo[2] - t], [h_lo[0], h_hi[1] + t, h_hi[2] + t], 1),
			box([h_hi[0], h_lo[1] - t, h_lo[2] - t], [h_hi[0] + t, h_hi[1] + t, h_hi[2] + t], 0),
			box([h_lo[0], h_lo[1] - t, h_lo[2] - t], [h_hi[0], h_lo[1], h_hi[2] + t], 3),
			box([h_lo[0], h_hi[1], h_lo[2] - t], [h_hi[0], h_hi[1] + t, h_hi[2] + t], 2),
			box([h_lo[0], h_lo[1], h_lo[2] - t], [h_hi[0], h_hi[1], h_lo[2]], 5),
			box([h_lo[0], h_lo[1], h_hi[2]], [h_hi[0], h_hi[1], h_hi[2] + t], 4)
		];

		// player starts: above the highest ground near the middle
		const start_z = terrain_top + 96;
		const starts = [[0, 0], [128, 0], [-128, 0], [0, 128], [0, -128]].map(([x, y], i) =>
			'{\n"classname" "' + (i === 0 ? 'info_player_start' : 'info_player_deathmatch') + '"\n"origin" "' + x + ' ' + y + ' ' + fmt(start_z) + '"\n}\n');

		const map_text = '// ' + this.name + ' - made by wow.export from a World of Warcraft map\n'
			+ '{\n"classname" "worldspawn"\n"message" "' + this.name + '"\n"_ambient" "40"\n"gridsize" "512 512 1024"\n' + brushes.join('') + '}\n'
			+ starts.join('') + ents.join('');

		await this.write('maps/' + this.name + '.map', map_text);
		await this.write('shaders/' + this.name + '.shader', this.shader_text());
		await this.write('shaders/shaderlist.txt', this.name + '\n');

		this.report = {
			map: this.name,
			scale,
			centreYards: centre,
			boundsMin: h_lo,
			boundsMax: h_hi,
			playerStart: [0, 0, start_z],
			stats,
			issues: this.issues,
			files: this.files.length
		};

		await fsp.writeFile(path.join(this.out, this.name + '_report.json'), JSON.stringify(this.report, null, '\t'));
		return this.report;
	}

	/**
	 * Compile the map (bsp stage, then light) with a q3map2-family compiler.
	 * @param {string} compiler path of duracrete.exe / q3map2.exe
	 * @param {object} opts { light: boolean, onOutput }
	 */
	async compile(compiler, opts = {}) {
		const map_file = path.join(this.base, 'maps', this.name + '.map');
		const common = ['-game', 'ja', '-fs_basepath', this.out, '-fs_game', 'base'];
		const run = (args) => new Promise((resolve, reject) => {
			const proc = spawn(compiler, args, { cwd: path.dirname(compiler), windowsHide: true });
			let tail = '';
			const on_data = (d) => {
				tail = (tail + d.toString()).slice(-6000);
				opts.onOutput?.(d.toString());
			};

			proc.stdout.on('data', on_data);
			proc.stderr.on('data', on_data);
			proc.on('error', reject);
			proc.on('close', code => (code === 0 ? resolve(tail) : reject(new Error('Map compiler stopped with code ' + code + ':\n' + tail.slice(-1500)))));
		});

		const stages = [];
		stages.push(await run([...common, '-meta', '-patchmeta', map_file]));
		if (opts.light !== false)
			stages.push(await run([...common, '-light', '-fast', '-filter', map_file]));

		const bsp = path.join(this.base, 'maps', this.name + '.bsp');
		await fsp.access(bsp);
		return { bsp, log: stages.map(s => s.slice(-1200)) };
	}
}

module.exports = JAMapBuilder;
module.exports.read_obj = read_obj;
module.exports.read_mtl = read_mtl;
module.exports.read_csv = read_csv;
module.exports.angles_matrix = angles_matrix;

// command line
if (require.main === module) {
	(async () => {
		const args = process.argv.slice(2);
		const flag = (name) => {
			const i = args.indexOf(name);
			return i === -1 ? undefined : args[i + 1];
		};

		const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--scale', '--compiler', '--out'].includes(args[i - 1])));
		if (positional.length < 2) {
			console.log('usage: JAMapBuilder.js <export folder> <map name> [--scale 30] [--out folder] [--compiler duracrete.exe] [--solid-doodads] [--no-light]');
			process.exit(1);
		}

		const builder = new JAMapBuilder(positional[0], positional[1], {
			scale: flag('--scale') ? parseFloat(flag('--scale')) : undefined,
			out: flag('--out'),
			solidDoodads: args.includes('--solid-doodads'),
			log: (t) => console.log(t)
		});

		const report = await builder.build();
		console.log(JSON.stringify(report, null, 1));
		if (flag('--compiler')) {
			const res = await builder.compile(flag('--compiler'), { light: !args.includes('--no-light') });
			console.log('compiled', res.bsp);
			for (const l of res.log)
				console.log(l);
		}
	})().catch(e => {
		console.error(e.message);
		process.exit(1);
	});
}
