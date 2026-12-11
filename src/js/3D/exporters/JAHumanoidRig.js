/*!
	wow.export (https://github.com/Kruithne/wow.export)
	License: MIT
 */

// Fits a dressed WoW humanoid character onto Jedi Academy's player skeleton (models/players/_humanoid),
// so it plays the game's own animations and can be chosen as a player model.
//
// The game's skeleton and the tags of its player models are read from the user's own copy of the
// game (GameData/base); nothing of them is stored here.
//
// How: every WoW bone that carries a stretch of the body (spine piece, upper arm, forearm, hand, finger,
// thigh, shin, foot) gets a transform that puts its joint onto the game skeleton's joint for that part,
// turns it to point where the game's bone points and stretches it to the game bone's length (its
// thickness grows with the overall size only). The mesh follows these transforms with its own WoW
// weights, so it ends up in the game's bind pose, and the weights are handed to the matching game bones.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');

// ---- reading the game's files -------------------------------------------------------------------------------------

/** Entries of a zip (pk3): name -> { offset, method, size }. */
const zip_entries = (buf) => {
	let eocd = -1;
	for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) {
			eocd = i;
			break;
		}
	}

	if (eocd < 0)
		return new Map();

	const count = buf.readUInt16LE(eocd + 10);
	let p = buf.readUInt32LE(eocd + 16);
	const out = new Map();
	for (let i = 0; i < count && buf.readUInt32LE(p) === 0x02014b50; i++) {
		const method = buf.readUInt16LE(p + 10);
		const csize = buf.readUInt32LE(p + 20);
		const name_len = buf.readUInt16LE(p + 28), extra_len = buf.readUInt16LE(p + 30), comment_len = buf.readUInt16LE(p + 32);
		const local = buf.readUInt32LE(p + 42);
		const name = buf.toString('latin1', p + 46, p + 46 + name_len);
		out.set(name.toLowerCase(), { local, method, csize });
		p += 46 + name_len + extra_len + comment_len;
	}

	return out;
};

const zip_read = (buf, e) => {
	const name_len = buf.readUInt16LE(e.local + 26), extra_len = buf.readUInt16LE(e.local + 28);
	const start = e.local + 30 + name_len + extra_len;
	const data = buf.subarray(start, start + e.csize);
	return e.method === 0 ? Buffer.from(data) : zlib.inflateRawSync(data);
};

/**
 * A file of the game as the game would find it: loose in base/, else in the last pk3 (by name) that has it.
 * @param {string} base path of GameData/base
 * @param {string} name game path
 * @returns {Promise<Buffer|null>}
 */
const read_game_file = async (base, name) => {
	const loose = path.join(base, name);
	if (fs.existsSync(loose))
		return fsp.readFile(loose);

	// the game's own assets first (a mod in base/ may replace Kyle or the skeleton with something else)
	const all = (await fsp.readdir(base)).filter(f => f.toLowerCase().endsWith('.pk3')).sort().reverse();
	const own = (f) => /^(0-)?assets\d/i.test(f);
	const pk3s = [...all.filter(own), ...all.filter(f => !own(f))];
	for (const f of pk3s) {
		// only the end of the file (its directory) is read, then the one entry
		const fh = await fsp.open(path.join(base, f), 'r');
		try {
			const size = (await fh.stat()).size;
			const tail_len = Math.min(size, 65557);
			const tail = Buffer.alloc(tail_len);
			await fh.read(tail, 0, tail_len, size - tail_len);
			let eocd = -1;
			for (let i = tail_len - 22; i >= 0; i--) {
				if (tail.readUInt32LE(i) === 0x06054b50) {
					eocd = i;
					break;
				}
			}

			if (eocd < 0)
				continue;

			const dir_size = tail.readUInt32LE(eocd + 12), dir_ofs = tail.readUInt32LE(eocd + 16);
			const dir = Buffer.alloc(dir_size);
			await fh.read(dir, 0, dir_size, dir_ofs);
			const wanted = name.toLowerCase();
			for (let p = 0; p + 46 <= dir.length && dir.readUInt32LE(p) === 0x02014b50;) {
				const name_len = dir.readUInt16LE(p + 28), extra_len = dir.readUInt16LE(p + 30), comment_len = dir.readUInt16LE(p + 32);
				if (dir.toString('latin1', p + 46, p + 46 + name_len).toLowerCase() === wanted) {
					const method = dir.readUInt16LE(p + 10), csize = dir.readUInt32LE(p + 20), local = dir.readUInt32LE(p + 42);
					const head = Buffer.alloc(30);
					await fh.read(head, 0, 30, local);
					const start = local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
					const data = Buffer.alloc(csize);
					await fh.read(data, 0, csize, start);
					return method === 0 ? data : zlib.inflateRawSync(data);
				}

				p += 46 + name_len + extra_len + comment_len;
			}
		} finally {
			await fh.close();
		}
	}

	return null;
};

/** The skeleton of a .gla: [{ name, parent, base: 12 floats (3x4, row-major) }] and its header values. */
const read_gla_skeleton = (buf) => {
	if (buf.toString('latin1', 0, 4) !== '2LGA')
		throw new Error('not a Ghoul2 skeleton');

	const num_bones = buf.readInt32LE(84);
	const bones = [];
	for (let i = 0; i < num_bones; i++) {
		const o = 100 + buf.readInt32LE(100 + i * 4);
		const name = buf.toString('latin1', o, o + 64).split('\0')[0];
		const flags = buf.readUInt32LE(o + 64);
		const parent = buf.readInt32LE(o + 68);
		const base = [];
		for (let k = 0; k < 12; k++)
			base.push(buf.readFloatLE(o + 72 + k * 4));
		bones.push({ name, flags, parent, base });
	}

	return { name: buf.toString('latin1', 8, 72).split('\0')[0], scale: buf.readFloatLE(72), bones };
};

/** The lowest point (z) of a .glm's first detail level, tags left out: where the model's soles are at rest. */
const read_glm_min_z = (buf) => {
	const ofs_lods = buf.readInt32LE(148), num_surfaces = buf.readInt32LE(152);
	let min = Infinity;
	for (let i = 0; i < num_surfaces; i++) {
		const h = 164 + buf.readInt32LE(164 + i * 4);
		if (buf.readUInt32LE(h + 64) & 1)
			continue;
		const s = ofs_lods + 4 + buf.readInt32LE(ofs_lods + 4 + i * 4);
		const num_verts = buf.readInt32LE(s + 12), ofs_verts = buf.readInt32LE(s + 16);
		for (let v = 0; v < num_verts; v++)
			min = Math.min(min, buf.readFloatLE(s + ofs_verts + v * 32 + 20));
	}
	return min;
};

/**
 * The vertices of a .glm's first detail level that ride on one bone only, tags left out: [{ p: [3], bone }] (the
 * bone as the skeleton numbers it).
 */
const read_glm_rigid_verts = (buf) => {
	const ofs_lods = buf.readInt32LE(148), num_surfaces = buf.readInt32LE(152);
	const out = [];
	for (let i = 0; i < num_surfaces; i++) {
		const h = 164 + buf.readInt32LE(164 + i * 4);
		if (buf.readUInt32LE(h + 64) & 1)
			continue;
		const s = ofs_lods + 4 + buf.readInt32LE(ofs_lods + 4 + i * 4);
		const num_verts = buf.readInt32LE(s + 12), ofs_verts = buf.readInt32LE(s + 16), ofs_refs = buf.readInt32LE(s + 32);
		for (let v = 0; v < num_verts; v++) {
			const o = s + ofs_verts + v * 32;
			const packed = buf.readUInt32LE(o + 24);
			const n = ((packed >>> 30) & 3) + 1;
			const bones = new Set();
			for (let k = 0; k < n; k++)
				bones.add(buf.readInt32LE(s + ofs_refs + ((packed >>> (5 * k)) & 31) * 4));
			if (bones.size === 1)
				out.push({ p: [buf.readFloatLE(o + 12), buf.readFloatLE(o + 16), buf.readFloatLE(o + 20)], bone: [...bones][0] });
		}
	}
	return out;
};

/** The tag (bolt) surfaces of a .glm, first detail level: [{ name, positions, normals, bones: [bone per vertex] }]. */
const read_glm_tags = (buf) => {
	if (buf.toString('latin1', 0, 4) !== '2LGM')
		throw new Error('not a Ghoul2 model');

	// header: ..., numLODs 144, ofsLODs 148, numSurfaces 152, ofsSurfHierarchy 156, ofsEnd 160; the hierarchy's
	// offset table follows the header
	const ofs_lods = buf.readInt32LE(148);
	const num_surfaces = buf.readInt32LE(152);
	const hier = [];
	const table = 164;
	for (let i = 0; i < num_surfaces; i++) {
		const o = table + buf.readInt32LE(table + i * 4);
		hier.push({ name: buf.toString('latin1', o, o + 64).split('\0')[0], flags: buf.readUInt32LE(o + 64) });
	}

	const lod = ofs_lods;
	const tags = [];
	for (let i = 0; i < num_surfaces; i++) {
		if (!(hier[i].flags & 1))
			continue;

		const s = lod + 4 + buf.readInt32LE(lod + 4 + i * 4);
		const num_verts = buf.readInt32LE(s + 12);
		const ofs_verts = buf.readInt32LE(s + 16);
		const ofs_refs = buf.readInt32LE(s + 32);
		const positions = [], normals = [], bones = [];
		for (let v = 0; v < num_verts; v++) {
			const o = s + ofs_verts + v * 32;
			normals.push(buf.readFloatLE(o), buf.readFloatLE(o + 4), buf.readFloatLE(o + 8));
			positions.push(buf.readFloatLE(o + 12), buf.readFloatLE(o + 16), buf.readFloatLE(o + 20));
			const packed = buf.readUInt32LE(o + 24);
			bones.push(buf.readInt32LE(s + ofs_refs + (packed & 31) * 4));
		}

		tags.push({ name: hier[i].name, positions, normals, bones });
	}

	return tags;
};

// ---- the WoW skeleton -----------------------------------------------------------------------------------------------

// pieces of the body: the WoW bone that carries it, the WoW bone where it ends, and the game bones of both ends
const SEGMENTS = [
	// spine
	{ wow: 'Root', end: 'SpineLow', ja: 'pelvis', ja_end: 'lower_lumbar' },
	{ wow: 'SpineLow', end: 'EXP_C1_Spine2', ja: 'lower_lumbar', ja_end: 'upper_lumbar' },
	{ wow: 'EXP_C1_Spine2', end: 'Chest', ja: 'upper_lumbar', ja_end: 'thoracic' },
	{ wow: 'Chest', end: 'EXP_C1_Neck1', ja: 'thoracic', ja_end: 'cervical' },
	{ wow: 'EXP_C1_Neck1', end: 'Head', ja: 'cervical', ja_end: 'cranium' },
	{ wow: 'Head', end: null, ja: 'cranium', ja_end: null }
];

for (const [W, J, j] of [['R', 'r', 'r'], ['L', 'l', 'l']]) {
	SEGMENTS.push(
		{ wow: 'Shoulder' + W, end: 'Arm' + W, ja: J + 'clavical', ja_end: J + 'humerus' },
		{ wow: 'Arm' + W, end: 'Elbow' + W, ja: J + 'humerus', ja_end: J + 'radius' },
		{ wow: 'Elbow' + W, end: 'Hand' + W, ja: J + 'radius', ja_end: J + 'hand' },
		// (the game's hand has three finger groups; the fingers keep their shape and ride on the hand)
		{ wow: 'Hand' + W, end: 'IndexFinger' + W, ja: J + 'hand', ja_end: j + '_d2_j1' },
		{ wow: 'EXP_' + W + '1_Leg1Twist1', end: 'EXP_' + W + '1_Leg2Twist1', ja: J + 'femurYZ', ja_end: J + 'tibia' },
		{ wow: 'EXP_' + W + '1_Leg2Twist1', end: '@ankle' + W, ja: J + 'tibia', ja_end: J + 'talus' },
		// (no toe bone in the game: the foot keeps its shape)
		{ wow: '@ankle' + W, end: null, ja: J + 'talus', ja_end: null }
	);
}

// which game bone a WoW bone's weight goes to (bones not named here take their nearest named ancestor's)
const WEIGHT_MAP = { Root: 'pelvis', EXP_C1_Pelvis1: 'pelvis', SpineLow: 'lower_lumbar', EXP_C1_Spine2: 'upper_lumbar', Chest: 'thoracic', EXP_C1_Neck1: 'cervical', EXP_C1_Neck2: 'cervical', Head: 'cranium', Jaw: 'jaw' };
for (const [W, J, j] of [['R', 'r', 'r'], ['L', 'l', 'l']]) {
	Object.assign(WEIGHT_MAP, {
		['Shoulder' + W]: J + 'clavical', ['Arm' + W]: J + 'humerus', ['EXP_' + W + '1_Arm1Twist2']: J + 'humerusX', ['EXP_' + W + '1_Arm1Twist3']: J + 'humerusX',
		['Elbow' + W]: J + 'radius', ['EXP_' + W + '1_Arm2Twist2']: J + 'radiusX', ['EXP_' + W + '1_Arm2Twist3']: J + 'radiusX', ['Hand' + W]: J + 'hand',
		// the game's hand: d1 thumb, d2 index (and middle), d4 ring (and little finger)
		['Thumb' + W]: j + '_d1_j1', ['ThumbTip' + W]: j + '_d1_j2', ['IndexFinger' + W]: j + '_d2_j1', ['IndexFingerTip' + W]: j + '_d2_j2',
		['MiddleFinger' + W]: j + '_d2_j1', ['MiddleFingerTip' + W]: j + '_d2_j2', ['RingFinger' + W]: j + '_d4_j1', ['RingFingerTip' + W]: j + '_d4_j2',
		['PinkyFinger' + W]: j + '_d4_j1', ['PinkyFingerTip' + W]: j + '_d4_j2',
		['EXP_' + W + '1_Leg1Twist1']: J + 'femurYZ', ['EXP_' + W + '1_Leg1Twist3']: J + 'femurX', ['EXP_' + W + '1_Leg2Twist1']: J + 'tibia',
		// (the foot's parent sits at the ankle but turns with the shin in every WoW motion - part of the boot's shaft
		// is on it; only the foot below it bends, so it goes with the shin)
		['@ankle' + W]: J + 'tibia', ['Foot' + W]: J + 'talus', ['@toe' + W]: J + 'talus', ['EXP_' + W + '1_Eye1']: (J === 'r' ? 'reye' : 'leye')
	});
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const scl = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = len(a) || 1; return scl(a, 1 / l); };

// the smallest rotation (3x3, row-major) that turns unit vector a onto unit vector b
const rotation_between = (a, b) => {
	const v = cross(a, b), c = dot(a, b);
	if (c < -0.9999) {
		// opposite: half a turn about any perpendicular axis
		const p = norm(Math.abs(a[0]) < 0.9 ? cross(a, [1, 0, 0]) : cross(a, [0, 1, 0]));
		return [2 * p[0] * p[0] - 1, 2 * p[0] * p[1], 2 * p[0] * p[2], 2 * p[1] * p[0], 2 * p[1] * p[1] - 1, 2 * p[1] * p[2], 2 * p[2] * p[0], 2 * p[2] * p[1], 2 * p[2] * p[2] - 1];
	}

	const k = 1 / (1 + c);
	return [
		v[0] * v[0] * k + c, v[0] * v[1] * k - v[2], v[0] * v[2] * k + v[1],
		v[1] * v[0] * k + v[2], v[1] * v[1] * k + c, v[1] * v[2] * k - v[0],
		v[2] * v[0] * k - v[1], v[2] * v[1] * k + v[0], v[2] * v[2] * k + c
	];
};

const mat_vec = (m, v) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
const transpose3 = (m) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
const mul3 = (a, b) => [0, 1, 2].flatMap(r => [0, 1, 2].map(c => a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c]));
// a turn of angle t about unit axis k
const axis_angle = (k, t) => {
	const c = Math.cos(t), s = Math.sin(t), u = 1 - c;
	return [
		c + u * k[0] * k[0], u * k[0] * k[1] - s * k[2], u * k[0] * k[2] + s * k[1],
		u * k[1] * k[0] + s * k[2], c + u * k[1] * k[1], u * k[1] * k[2] - s * k[0],
		u * k[2] * k[0] - s * k[1], u * k[2] * k[1] + s * k[0], c + u * k[2] * k[2]
	];
};

/**
 * Work out the fit.
 * @param {object[]} wow_bones the character's bones: { name (BoneMapper name without "bone_"), parent, joint: [3] in the
 *   game's bind-pose axes (x left, y back, z up) and units, already turned to face -y }
 * @param {object} ja { bones: [{ name, base }] } from read_gla_skeleton
 * @param {object} [opts] { soles: { game, wow } } the lowest points of the game model's and his mesh at rest;
 *   { feet: { L|R: { game, wow } } } each foot's direction at rest (ankle to toe tip) on the game model and on him;
 *   { stand: { [game bone name]: 3x3 } } the game bones' turns (bind -> posed) in its stand, for the legs
 * @returns {{ transform(bone, v): number[], rotate(bone, n): number[], ja_bone(bone): number, issues: string[] }}
 */
const build_fit = (wow_bones, ja, opts = {}) => {
	const issues = [];
	const by_name = new Map();
	wow_bones.forEach((b, i) => {
		if (!by_name.has(b.name))
			by_name.set(b.name, i);
	});

	const children = wow_bones.map(() => []);
	wow_bones.forEach((b, i) => {
		if (b.parent >= 0 && b.parent < wow_bones.length)
			children[b.parent].push(i);
	});

	// bones the key-bone names do not cover: the ankle is the foot's parent, the toe the foot's child furthest forward
	for (const W of ['R', 'L']) {
		const foot = by_name.get('Foot' + W);
		if (foot === undefined)
			continue;

		const ankle = wow_bones[foot].parent;
		if (ankle >= 0)
			by_name.set('@ankle' + W, ankle);

		let toe = -1, best = Infinity;
		for (const c of children[foot]) {
			const y = wow_bones[c].joint[1];
			if (y < best && len(sub(wow_bones[c].joint, wow_bones[foot].joint)) > 1e-3) {
				best = y;
				toe = c;
			}
		}

		if (toe >= 0)
			by_name.set('@toe' + W, toe);
	}

	const ja_index = new Map(ja.bones.map((b, i) => [b.name, i]));
	const ja_joint = (name) => {
		const b = ja.bones[ja_index.get(name)];
		return b ? [b.base[3], b.base[7], b.base[11]] : null;
	};

	// overall size: the head's height over the floor
	const head = by_name.get('Head');
	const g = head !== undefined ? ja_joint('cranium')[2] / Math.max(1e-3, wow_bones[head].joint[2]) : 1;

	// The torso, neck and head keep their WoW shape at the overall size, standing where the game's pelvis
	// stands (the spines are divided differently: WoW's pelvis-to-lower-spine piece is a fifth of the game's,
	// so stretching piece by piece would tear the hips apart). The game bends the spine gently anyway.
	const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];
	const root = by_name.get('Root');
	const ja_pelvis = ja_joint('pelvis');
	const torso = root !== undefined
		? { J: wow_bones[root].joint, J2: [ja_pelvis[0], ja_pelvis[1], wow_bones[root].joint[2] * g], R: IDENTITY, along: g, axis: [0, 0, 1], la: 0 }
		: { J: [0, 0, 0], J2: [0, 0, 0], R: IDENTITY, along: g, axis: [0, 0, 1], la: 0 };
	const TORSO = new Set(['Root', 'SpineLow', 'EXP_C1_Spine2', 'Chest', 'EXP_C1_Neck1', 'Head']);

	// the feet keep their own ankle height (the game's ankle sits higher; moving WoW's ankle up to it would lift
	// the soles off the floor): the end of the shin and the foot go under the game's ankle at WoW's height. With
	// opts.soles ({ game, wow }: the lowest point of the game model's mesh and of his, at rest) his soles stand where
	// the game model's do at rest (the game's bind pose stands a little taller than its animations: its soles are
	// over the floor there, on it in the animations)
	const ankle_target = (W) => {
		const a = by_name.get('@ankle' + W), t = ja_joint((W === 'R' ? 'r' : 'l') + 'talus');
		if (a === undefined || !t)
			return t;
		// (opts.lift: raised so his soles stand on the floor in the game's stand, measured by the exporter)
		const z = (opts.soles ? opts.soles.game + (wow_bones[a].joint[2] - opts.soles.wow) * g : wow_bones[a].joint[2] * g) + (opts.lift ?? 0);
		return [t[0], t[1], z];
	};

	// one transform per body piece
	const fits = new Map(); // wow bone -> { J, J2, R, along, axis, la }
	for (const s of SEGMENTS) {
		const b = by_name.get(s.wow);
		if (b !== undefined && TORSO.has(s.wow)) {
			fits.set(b, torso);
			continue;
		}

		const side = s.wow.match(/(R|L)$|_(R|L)1_/);
		const W = side ? (side[1] ?? side[2]) : null;
		let J2 = ja_joint(s.ja);
		if (s.wow.startsWith('@ankle'))
			J2 = ankle_target(W);

		if (b === undefined || !J2) {
			issues.push('the character has no bone for ' + s.ja + ' (' + s.wow + '); it follows its parent');
			continue;
		}

		const J = wow_bones[b].joint;
		const e = s.end ? by_name.get(s.end) : undefined;
		let E2 = s.ja_end ? ja_joint(s.ja_end) : null;
		if (s.end && s.end.startsWith('@ankle'))
			E2 = ankle_target(W);

		if (e === undefined || !E2) {
			// The foot turned so the game's stand (opts.stand: each game bone's turn in the first frame of BOTH_STAND1)
			// brings it back to his WoW rest foot: the idle shows his feet as WoW has them. (Without the stand: onto the
			// game model's foot at rest, opts.feet[W] - ankle-to-toe directions on it and on him.)
			const st = s.wow.startsWith('@ankle') ? opts.stand?.[s.ja] : null;
			const fd = s.wow.startsWith('@ankle') ? opts.feet?.[W] : null;
			const R = st ? transpose3(st) : fd ? rotation_between(norm(fd.wow), norm(fd.game)) : IDENTITY;
			fits.set(b, { J, J2, R, along: g, axis: [0, 0, 1], la: 0 });
			continue;
		}

		const a = sub(wow_bones[e].joint, J), t = sub(E2, J2);
		const la = len(a), lt = len(t);
		if (la < 1e-4 || lt < 1e-4) {
			fits.set(b, { J, J2, R: IDENTITY, along: g, axis: [0, 0, 1], la: 0 });
			continue;
		}

		let R = rotation_between(norm(a), norm(t));
		// a thigh or shin keeps pointing along the game's bone, twisted about it so the game's stand turns it to face
		// where his WoW rest piece faces (the idle shows his legs as WoW has them, not twisted as the game's bind pose)
		const st = /^[lr](femurYZ|tibia)$/.test(s.ja) ? opts.stand?.[s.ja] : null;
		if (st) {
			const k = norm(t), f = [0, -1, 0];
			const flat = (v) => norm(sub(v, scl(k, dot(v, k))));
			const c = flat(mat_vec(R, f)), want = flat(mat_vec(transpose3(st), f));
			R = mul3(axis_angle(k, Math.atan2(dot(cross(c, want), k), dot(c, want))), R);
		}
		fits.set(b, { J, J2, R, along: lt / la, axis: norm(a), la });
	}

	// every bone: the fit of itself or its nearest ancestor that has one; its game bone likewise
	const owner = new Int32Array(wow_bones.length).fill(-1);
	const target = new Int32Array(wow_bones.length).fill(-1);
	const name_of = new Map([...by_name].map(([n, i]) => [i, n]));
	const resolve = (i, depth = 0) => {
		if (owner[i] !== -1 || depth > 256)
			return;

		const p = wow_bones[i].parent;
		if (p >= 0 && p < wow_bones.length && p !== i)
			resolve(p, depth + 1);

		owner[i] = fits.has(i) ? i : (p >= 0 && p < wow_bones.length ? owner[p] : -2);
		const mapped = WEIGHT_MAP[name_of.get(i)];
		target[i] = mapped !== undefined && ja_index.has(mapped) ? ja_index.get(mapped) : (p >= 0 && p < wow_bones.length ? target[p] : -2);
	};

	for (let i = 0; i < wow_bones.length; i++)
		resolve(i);

	// The cloth that hangs from the belt (a tabard's or robe's lower part: WoW's loin chains, keyframed to sway in
	// every animation) on the game's two coat-tail bones: the back chain on "ltail", the front one on "rtail". Each
	// chain's first bone stays with the pelvis (the cloth stays on the belt); from its second bone down the cloth
	// rides the tail, which on his WoW motions moves exactly as that second bone does.
	const loin_tails = [];
	{
		const pelvis_bone = by_name.get('EXP_C1_Pelvis1') ?? root;
		const named = new Set(Object.keys(WEIGHT_MAP).map(n => by_name.get(n)).filter(i => i !== undefined));
		const below = (i) => { const out = []; const walk = (k) => { out.push(k); children[k].forEach(walk); }; walk(i); return out; };
		if (pelvis_bone !== undefined) {
			for (const top of children[pelvis_bone]) {
				// a chain of unmapped bones hanging down from the pelvis, at the middle of the body
				if (named.has(top) || children[top].length !== 1)
					continue;
				const second = children[top][0];
				const pj = wow_bones[pelvis_bone].joint, tj = wow_bones[top].joint, sj = wow_bones[second].joint;
				if (sj[2] >= tj[2] || Math.abs(tj[0] - pj[0]) > 0.5 * Math.abs(tj[1] - pj[1]) + 1e-3)
					continue;
				const tail = (tj[1] > pj[1]) ? 'ltail' : 'rtail'; // (game axes: +y is back)
				if (!ja_index.has(tail) || loin_tails.some(l => l.tail === tail))
					continue;
				const jt = ja_index.get(tail);
				for (const k of below(second))
					target[k] = jt;
				loin_tails.push({ tail, top, second, jt });
			}
		}
	}

	const pelvis = ja_index.get('pelvis');

	const transform = (bone, v) => {
		const f = fits.get(owner[bone]) ?? torso;

		// stretched along the piece between its two joints (beyond them: the overall size), the overall size
		// across it, turned and moved onto the game's joint
		const d = sub(v, f.J);
		const along = dot(d, f.axis);
		const inside = Math.max(0, Math.min(f.la, along));
		const stretched = inside * f.along + (along - inside) * g; // where the point lands along the piece
		const s = [d[0] * g + f.axis[0] * (stretched - along * g), d[1] * g + f.axis[1] * (stretched - along * g), d[2] * g + f.axis[2] * (stretched - along * g)];
		const r = mat_vec(f.R, s);
		return [r[0] + f.J2[0], r[1] + f.J2[1], r[2] + f.J2[2]];
	};

	const rotate = (bone, n) => {
		const f = fits.get(owner[bone]) ?? torso;
		return norm(mat_vec(f.R, n));
	};

	const ja_bone = (bone) => (target[bone] >= 0 ? target[bone] : pelvis);

	// ---- WoW motion on the game skeleton ----
	// every game bone turns as its WoW bone turns (seen from the game's bind pose: the fit's turn is undone
	// around it); the joints keep the game's bone lengths, the pelvis moves as WoW's root moves
	const source = ja.bones.map(b => {
		const n = RETARGET_SOURCE[b.name];
		for (const cand of n ?? []) {
			const i = by_name.get(cand);
			if (i !== undefined)
				return i;
		}
		return -1;
	});
	for (const l of loin_tails)
		source[l.jt] = l.second;

	const ja_children = ja.bones.map(() => []);
	ja.bones.forEach((b, i) => {
		if (b.parent >= 0)
			ja_children[b.parent].push(i);
	});
	const order = [];
	const visit = (i) => {
		order.push(i);
		for (const c of ja_children[i])
			visit(c);
	};
	ja.bones.forEach((b, i) => {
		if (b.parent < 0)
			visit(i);
	});

	const ja_joints = ja.bones.map(b => [b.base[3], b.base[7], b.base[11]]);
	const mat_mul = (a, b) => [
		a[0] * b[0] + a[1] * b[3] + a[2] * b[6], a[0] * b[1] + a[1] * b[4] + a[2] * b[7], a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
		a[3] * b[0] + a[4] * b[3] + a[5] * b[6], a[3] * b[1] + a[4] * b[4] + a[5] * b[7], a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
		a[6] * b[0] + a[7] * b[3] + a[8] * b[6], a[6] * b[1] + a[7] * b[4] + a[8] * b[7], a[6] * b[2] + a[7] * b[5] + a[8] * b[8]
	];
	const transpose = (m) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];

	/**
	 * One frame for the game skeleton.
	 * @param {(bone: number) => { R: number[], t: number[] }} world WoW bone's skinning matrix in the game's bind axes
	 *   (rest -> posed; R 3x3 row-major, t translation, game units)
	 * @param {number[]} root_frame the game's model_root frame (12 floats)
	 * @returns {Float32Array} per game bone the 3x4 matrix that takes its parent's frame to its own
	 */
	const retarget = (world, root_frame) => {
		const n = ja.bones.length;
		const Q = new Array(n), P = new Array(n), M = new Array(n);
		for (const j of order) {
			const b = source[j];
			const parent = ja.bones[j].parent;
			if (b >= 0) {
				const f = fits.get(owner[b]) ?? torso;
				Q[j] = mat_mul(mat_mul(f.R, world(b).R), transpose(f.R));
			} else {
				Q[j] = parent >= 0 ? Q[parent] : IDENTITY;
			}

			if (parent < 0) {
				P[j] = ja_joints[j];
			} else if (ja.bones[j].name === 'pelvis' && root !== undefined) {
				// the root's travel, at the overall size
				const w = world(root);
				const J = wow_bones[root].joint;
				const moved = mat_vec(w.R, J);
				P[j] = [0, 1, 2].map(k => ja_joints[j][k] + g * (moved[k] + w.t[k] - J[k]));
			} else {
				const off = sub(ja_joints[j], ja_joints[parent]);
				const r = mat_vec(Q[parent], off);
				P[j] = [P[parent][0] + r[0], P[parent][1] + r[1], P[parent][2] + r[2]];
			}

			const q = Q[j], qj = mat_vec(q, ja_joints[j]);
			M[j] = [q[0], q[1], q[2], P[j][0] - qj[0], q[3], q[4], q[5], P[j][1] - qj[1], q[6], q[7], q[8], P[j][2] - qj[2]];
		}

		// frames are relative to the parent's: inverse(parent) x own (the root keeps the game's own root frame)
		const out = new Float32Array(n * 12);
		for (let j = 0; j < n; j++) {
			const parent = ja.bones[j].parent;
			if (parent < 0) {
				out.set(root_frame, j * 12);
				continue;
			}

			const a = M[parent], m = M[j];
			const ra = [a[0], a[1], a[2], a[4], a[5], a[6], a[8], a[9], a[10]], rt = transpose(ra);
			const ta = [a[3], a[7], a[11]];
			const rm = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
			const r = mat_mul(rt, rm);
			const t = mat_vec(rt, [m[3] - ta[0], m[7] - ta[1], m[11] - ta[2]]);
			out.set([r[0], r[1], r[2], t[0], r[3], r[4], r[5], t[1], r[6], r[7], r[8], t[2]], j * 12);
		}

		return out;
	};

	// ---- the character's own proportions on the game's bones ----
	// The mesh keeps its WoW shape (only the overall size changes, standing where the game's pelvis stands); the game's
	// bones get their joints where his WoW joints are (a skeleton file of his own). Bones without a WoW counterpart keep
	// their place relative to their parent.
	const off = root !== undefined ? [ja_pelvis[0] - g * wow_bones[root].joint[0], ja_pelvis[1] - g * wow_bones[root].joint[1], 0] : [0, 0, 0];
	const T = (p) => [g * p[0] + off[0], g * p[1] + off[1], g * p[2] + off[2]];
	const n_ja = ja.bones.length;
	const B = new Array(n_ja), Rj = new Array(n_ja);
	for (const j of order) {
		const b = source[j], parent = ja.bones[j].parent;
		if (b >= 0) {
			B[j] = T(wow_bones[b].joint);
			// The legs keep their own rest shape: the game's thigh, shin and foot each turned his piece onto the game's
			// rest direction by a different amount (the game's legs splay out, his hang straight), which bent his knee
			// and ankle away from their WoW shape in every animation - the shins and feet looked broken. Unturned, his
			// legs take the game's motion as it is, knee and ankle as WoW has them.
			Rj[j] = /^[lr](femur|tibia|talus)/.test(ja.bones[j].name) ? IDENTITY : (fits.get(owner[b]) ?? torso).R;
		} else {
			B[j] = parent >= 0 ? [0, 1, 2].map(k => B[parent][k] + ja_joints[j][k] - ja_joints[parent][k]) : ja_joints[j].slice();
			Rj[j] = parent >= 0 ? Rj[parent] : IDENTITY;
		}
	}

	// world matrices (12 floats, bind -> posed) to frames relative to the parent (the root keeps the given root frame)
	const to_frames = (M, root_frame) => {
		const out = new Float32Array(n_ja * 12);
		for (let j = 0; j < n_ja; j++) {
			const parent = ja.bones[j].parent;
			if (parent < 0) {
				out.set(root_frame, j * 12);
				continue;
			}

			const a = M[parent], m = M[j];
			const rt = transpose([a[0], a[1], a[2], a[4], a[5], a[6], a[8], a[9], a[10]]);
			const r = mat_mul(rt, [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]]);
			const t = mat_vec(rt, [m[3] - a[3], m[7] - a[7], m[11] - a[11]]);
			out.set([r[0], r[1], r[2], t[0], r[3], r[4], r[5], t[1], r[6], r[7], r[8], t[2]], j * 12);
		}

		return out;
	};
	const pack = (W, P) => [W[0], W[1], W[2], P[0], W[3], W[4], W[5], P[1], W[6], W[7], W[8], P[2]];

	/**
	 * The game's own animation on his proportions: every bone turns as the game's does (from his rest direction to the
	 * game's: the fit's turn first), his limbs keep their length.
	 * @param {(j: number) => { Q: number[], P: number[] }} stock the game bone's world turn and posed joint (game bind space)
	 */
	const retarget_ja = (stock, root_frame) => {
		const M = new Array(n_ja), W = new Array(n_ja), P = new Array(n_ja);
		for (const j of order) {
			const parent = ja.bones[j].parent;
			const s = stock(j);
			W[j] = mat_mul(s.Q, Rj[j]);
			if (parent < 0)
				P[j] = B[j];
			else if (ja.bones[j].name === 'pelvis')
				P[j] = [0, 1, 2].map(k => B[j][k] + (s.P[k] - ja_joints[j][k]) * (B[j][2] / Math.max(1e-3, ja_joints[j][2])));
			else {
				const r = mat_vec(W[parent], sub(B[j], B[parent]));
				P[j] = [P[parent][0] + r[0], P[parent][1] + r[1], P[parent][2] + r[2]];
			}

			const wj = mat_vec(W[j], B[j]);
			M[j] = pack(W[j], [P[j][0] - wj[0], P[j][1] - wj[1], P[j][2] - wj[2]]);
		}

		// His feet on the floor: his legs are not the game's legs scaled with his hip height, so a bent stance put his
		// soles under the floor (or over it). His lower sole is put as high over the floor as the game character's
		// lower sole is (at his size; on the floor it stays on it): each sole is its ankle less the ankle's height over
		// the lowest point of that body's mesh at rest (own.soles: the game model's and his). The whole body below the
		// root moves by the difference.
		const ankles = ['ltalus', 'rtalus'].map(n => ja.bones.findIndex(b => b.name === n)).filter(i => i >= 0);
		if (ankles.length === 2 && own.soles) {
			const game_sole = (k) => stock(k).P[2] - (ja_joints[k][2] - own.soles.game);
			const k_low = game_sole(ankles[0]) <= game_sole(ankles[1]) ? ankles[0] : ankles[1];
			const his_sole = Math.min(...ankles.map(k => P[k][2] - (B[k][2] - own.soles.own)));
			const pelvis_j = ja.bones.findIndex(b => b.name === 'pelvis');
			const size = pelvis_j >= 0 ? B[pelvis_j][2] / Math.max(1e-3, ja_joints[pelvis_j][2]) : 1;
			const dz = Math.max(0, game_sole(k_low)) * size + Math.min(0, game_sole(k_low)) - his_sole;
			if (Math.abs(dz) > 1e-4) {
				for (let j = 0; j < n_ja; j++) {
					if (ja.bones[j].parent >= 0)
						M[j][11] += dz;
				}
			}
		}
		const frames = to_frames(M, root_frame);
		frames.world = M; // (bind -> posed per bone, below the root)
		return frames;
	};

	/**
	 * WoW's own animation, exactly as WoW skins him.
	 * @param {(bone: number) => { R: number[], t: number[] }} world WoW bone's skinning matrix (export space turned to the game's)
	 */
	const retarget_wow = (world, root_frame) => {
		const M = new Array(n_ja);
		for (const j of order) {
			const b = source[j], parent = ja.bones[j].parent;
			if (b < 0) {
				M[j] = parent >= 0 ? M[parent] : pack(IDENTITY, [0, 0, 0]);
				continue;
			}

			// in his scaled space x' = g x + off: posed = R (x' - off) + g t + off
			const w = world(b);
			const ro = mat_vec(w.R, off);
			M[j] = pack(w.R, [g * w.t[0] + off[0] - ro[0], g * w.t[1] + off[1] - ro[1], g * w.t[2] + off[2] - ro[2]]);
		}
		return to_frames(M, root_frame);
	};

	// a game bone's turn from his rest piece onto the game's (set_rest_turn: e.g. the feet, anchored to the game's stand)
	const set_rest_turn = (j, R) => { Rj[j] = R; };
	const own = { T, B, set_rest_turn, base: (j) => { const b = ja.bones[j].base; return [b[0], b[1], b[2], B[j][0], b[4], b[5], b[6], B[j][1], b[8], b[9], b[10], B[j][2]]; }, retarget_ja, retarget_wow, ja_joints };
	// (source[j]: the WoW bone whose turns drive game bone j on his WoW motions)
	// the fitted place of a point of a rigid piece on WoW bone "bone", turned by R about the piece's joint instead of
	// the piece's own turn (the exporter's turn for rigid armour pieces)
	const place_turned = (bone, v, R) => {
		const f = fits.get(owner[bone]) ?? torso;
		const d = mat_vec(R, scl(sub(v, f.J), g));
		return [d[0] + f.J2[0], d[1] + f.J2[1], d[2] + f.J2[2]];
	};
	return { transform, rotate, place_turned, ja_bone, retarget, own, issues, scale: g, source, loinTails: loin_tails.map(l => ({ tail: l.tail, wow: wow_bones[l.second].name })) };
};

/** The frames of a .gla: frame(f) -> Float32Array(numBones * 12), each bone relative to its parent. */
const read_gla_frames = (buf) => {
	const num_frames = buf.readInt32LE(76), ofs_frames = buf.readInt32LE(80), num_bones = buf.readInt32LE(84), ofs_pool = buf.readInt32LE(88);
	const frame = (f) => {
		const out = new Float32Array(num_bones * 12);
		for (let b = 0; b < num_bones; b++) {
			const o = ofs_frames + (f * num_bones + b) * 3;
			const idx = buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16);
			const p = ofs_pool + idx * 14;
			const w = buf.readUInt16LE(p) / 16383 - 2, x = buf.readUInt16LE(p + 2) / 16383 - 2, y = buf.readUInt16LE(p + 4) / 16383 - 2, z = buf.readUInt16LE(p + 6) / 16383 - 2;
			const t = [buf.readUInt16LE(p + 8) / 64 - 512, buf.readUInt16LE(p + 10) / 64 - 512, buf.readUInt16LE(p + 12) / 64 - 512];
			out.set([
				1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y), t[0],
				2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x), t[1],
				2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y), t[2]
			], b * 12);
		}
		return out;
	};
	return { numFrames: num_frames, numBones: num_bones, frame };
};

// game bone -> the WoW bones (first one the character has) whose turning it copies; bones not listed follow their parent
const RETARGET_SOURCE = {
	pelvis: ['Root'], Motion: ['Root'], lower_lumbar: ['SpineLow'], upper_lumbar: ['EXP_C1_Spine2', 'SpineLow'], thoracic: ['Chest'],
	cervical: ['EXP_C1_Neck1', 'Chest'], cranium: ['Head'], face: ['Head'], jaw: ['Jaw'],
	rclavical: ['ShoulderR'], rhumerus: ['ArmR'], rhumerusX: ['EXP_R1_Arm1Twist3', 'ArmR'], rradius: ['ElbowR'], rradiusX: ['EXP_R1_Arm2Twist3', 'ElbowR'],
	rhand: ['HandR'], rhang_tag_bone: ['HandR'], r_d1_j1: ['ThumbR'], r_d1_j2: ['ThumbTipR', 'ThumbR'], r_d2_j1: ['IndexFingerR'], r_d2_j2: ['IndexFingerTipR', 'IndexFingerR'],
	r_d4_j1: ['RingFingerR'], r_d4_j2: ['RingFingerTipR', 'RingFingerR'],
	lclavical: ['ShoulderL'], lhumerus: ['ArmL'], lhumerusX: ['EXP_L1_Arm1Twist3', 'ArmL'], lradius: ['ElbowL'], lradiusX: ['EXP_L1_Arm2Twist3', 'ElbowL'],
	lhand: ['HandL'], lhang_tag_bone: ['HandL'], l_d1_j1: ['ThumbL'], l_d1_j2: ['ThumbTipL', 'ThumbL'], l_d2_j1: ['IndexFingerL'], l_d2_j2: ['IndexFingerTipL', 'IndexFingerL'],
	l_d4_j1: ['RingFingerL'], l_d4_j2: ['RingFingerTipL', 'RingFingerL'],
	rfemurYZ: ['EXP_R1_Leg1Twist1'], rfemurX: ['EXP_R1_Leg1Twist3', 'EXP_R1_Leg1Twist1'], rtibia: ['EXP_R1_Leg2Twist1'], rtalus: ['FootR'],
	lfemurYZ: ['EXP_L1_Leg1Twist1'], lfemurX: ['EXP_L1_Leg1Twist3', 'EXP_L1_Leg1Twist1'], ltibia: ['EXP_L1_Leg2Twist1'], ltalus: ['FootL'],
	rtail: ['Root'], ltail: ['Root']
};

// ---- which WoW animation plays a game animation (the version on WoW's own motions) -----------------------------------
// WoW animation ids (AnimationData): 0 Stand, 1 Death, 4 Walk, 5 Run, 6 Dead, 8 StandWound, 9 CombatWound, 11/12 ShuffleLeft/Right,
// 13 WalkBackwards, 17 Attack1H, 18 Attack2H, 19 Attack2HL, 21/22/23 Parry1H/2H/2HL, 26 Ready1H, 27 Ready2H, 30 Dodge,
// 31 SpellPrecast, 32 SpellCast, 36 Block, 37 JumpStart, 38 Jump, 39 JumpEnd, 40 Fall, 41 SwimIdle, 42 Swim, 85 Attack1HPierce,
// 87 AttackOff, 88 AttackOffPierce, 1102 SpecialDual, 1322 CombatAbilityDualWield01
// First rule that matches wins; each lists WoW animations in order of preference. Swings take turns over the attack list.
// 'ready' and 'parry' are the stance and parry of the way he holds his weapons: two-handed, or one in each hand.
const MOTION_RULES = [
	[/DEATH/, [1]],
	[/DEAD/, [6, 1]],
	[/SWIM.*(FORWARD|_F)/, [42, 5]],
	[/SWIM/, [41, 0]],
	[/LAND/, [39, 0]],
	[/INAIR|FALL|_FLIP_|_BUTTERFLY|_WALL_|_JUMP[^A]*$|FORCEJUMP|FORCEINAIR/, [38, 40, 37]],
	[/JUMP/, [37, 38]],
	[/ROLL|DODGE/, [30, 0]],
	[/PAIN|_HIT|KNOCKDOWN|GETUP/, [9, 8, 0]],
	[/^(BOTH|TORSO)_(D|P|K|V|B|H)\d_|PARRY|BLOCK|DEFLECT|KNOCKAWAY|BOUNCE|BROKEN|SABERBLOCK/, ['parry']],
	[/^(BOTH|TORSO)_A\d_|ATTACK|_STAB|_SPIN|LUNGE|_SPECIAL|SABERPULL|SABERTHROW|_CUT|_SWING|_SLASH|MELEE/, ['swing']],
	[/^(BOTH|TORSO)_(S|R|T)\d_/, ['ready']],
	[/FORCE|GESTURE|POWER|GRIP|LIGHTNING|HEAL|PUSH|PULL|RAGE|DRAIN|ABSORB|PROTECT|MINDTRICK/, [32, 31, 0]],
	[/STRAFE.*LEFT|_LEFT1?$|WALKLEFT|RUNLEFT/, [11, 4]],
	[/STRAFE.*RIGHT|_RIGHT1?$|WALKRIGHT|RUNRIGHT/, [12, 4]],
	[/WALKBACK|RUNBACK|BACKWARD/, [13, 4]],
	[/WALK/, [4, 5]],
	[/RUN|SPRINT/, [5, 4]],
	[/SABER.*STANCE|READY|_STAND[2-6]|ATTACK_STANCE|COMBAT/, ['ready']],
	[/STAND|IDLE|CROUCH|SIT|KNEEL|MEDITATE|GUARD/, [0]],
	[/.*/, [0]]
];
// One weapon in both hands: Ready2H, Parry2H, and Attack2H, Attack2HL, Attack1H.
// A weapon in each hand (as WoW plays a dual-wielder): Ready1H, Parry1H, and the main and off hand taking turns:
// Attack1H, AttackOff, Attack1HPierce, AttackOffPierce, CombatAbilityDualWield01, SpecialDual.
const MOTION_SETS = {
	two_hand: { ready: [27, 26, 0], parry: [22, 21, 36, 27], swing: [18, 19, 17] },
	dual: { ready: [26, 27, 0], parry: [21, 22, 36, 26], swing: [17, 87, 85, 88, 1322, 1102, 18] }
};
const MOTION_LOOPED = new Set([0, 4, 5, 11, 12, 13, 26, 27, 38, 40, 41, 42]);
// The game's moves of a saber in each hand (style 6: its dual stance, swings, parries...) play the dual set;
// every other weapon move (one saber, staff) the two-handed one - one weapon is held as WoW holds a two-hander.
const DUAL_MOVE = /SABERDUAL|DUAL_|_DUAL|^(BOTH|TORSO)_[A-Z]6_/;

/**
 * Pick the WoW animation for every game animation of the game's animation.cfg.
 * @param {string} cfg_text the game's models/players/_humanoid/animation.cfg
 * @param {Set<number>} have WoW animation ids the character has
 * @returns {{ name, frames, loop, fps, wow }[]} game entries with their length, and the WoW id (-1: none)
 */
const choose_motions = (cfg_text, have) => {
	const swings = {}, turn = {};
	for (const k of Object.keys(MOTION_SETS)) {
		swings[k] = MOTION_SETS[k].swing.filter(id => have.has(id));
		turn[k] = 0;
	}
	const out = [];
	for (const line of cfg_text.split(/\r?\n/)) {
		const m = line.match(/^\s*([A-Z][A-Z0-9_]+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?[\d.]+)/);
		if (!m)
			continue;

		const [, name, , frames, loop, fps] = m;
		const kind = DUAL_MOVE.test(name) ? 'dual' : 'two_hand';
		const set = MOTION_SETS[kind], MOTION_SWINGS = swings[kind];
		let wow = -1;
		for (const [re, list] of MOTION_RULES) {
			if (!re.test(name))
				continue;

			const ids = list[0] === 'swing' ? MOTION_SWINGS.map((_, k) => MOTION_SWINGS[(turn[kind] + k) % MOTION_SWINGS.length]) : (set[list[0]] ?? list);
			wow = ids.find(id => have.has(id)) ?? -1;
			if (list[0] === 'swing')
				turn[kind]++;
			if (wow >= 0)
				break;
		}

		if (wow < 0 && have.has(0))
			wow = 0;

		out.push({ name, frames: Number(frames), loop: Number(loop), fps: Number(fps), wow });
	}

	return out;
};

module.exports = { read_game_file, read_gla_skeleton, read_gla_frames, read_glm_tags, read_glm_min_z, read_glm_rigid_verts, build_fit, rotation_between, choose_motions, MOTION_LOOPED };
