/*!
	wow.export (https://github.com/Kruithne/wow.export)
	License: MIT
 */

// Detail levels for Ghoul2 meshes: fewer triangles for a surface seen from afar.
//
// Quadric error edge collapse (Garland and Heckbert), done as half-edge collapses: a vertex is only ever moved onto
// one of its neighbours, so every vertex left is one of the original ones, with its own texture coordinate, normal
// and bone weights untouched. Vertices that share their place (texture seams, hard edges) move together and only
// along their seam, each copy onto the copy beside it, so no seam opens; vertices on an open border never move,
// so the surface keeps its outline.

// ---- a small binary heap of [cost, from, to, stamp] -------------------------------------------------------------------

class Heap {
	constructor() {
		this.items = [];
	}

	push(item) {
		const a = this.items;
		a.push(item);
		let i = a.length - 1;
		while (i > 0) {
			const p = (i - 1) >> 1;
			if (a[p][0] <= a[i][0])
				break;
			[a[p], a[i]] = [a[i], a[p]];
			i = p;
		}
	}

	pop() {
		const a = this.items;
		const top = a[0];
		const last = a.pop();
		if (a.length > 0) {
			a[0] = last;
			let i = 0;
			for (;;) {
				const l = i * 2 + 1, r = l + 1;
				let m = i;
				if (l < a.length && a[l][0] < a[m][0])
					m = l;
				if (r < a.length && a[r][0] < a[m][0])
					m = r;
				if (m === i)
					break;
				[a[m], a[i]] = [a[i], a[m]];
				i = m;
			}
		}

		return top;
	}

	get size() {
		return this.items.length;
	}
}

// ---- quadrics: the 10 distinct values of a symmetric 4x4 matrix -------------------------------------------------------

const plane_quadric = (a, b, c, d, w) => [a * a * w, a * b * w, a * c * w, a * d * w, b * b * w, b * c * w, b * d * w, c * c * w, c * d * w, d * d * w];

const quadric_error = (q, x, y, z) =>
	q[0] * x * x + 2 * q[1] * x * y + 2 * q[2] * x * z + 2 * q[3] * x +
	q[4] * y * y + 2 * q[5] * y * z + 2 * q[6] * y +
	q[7] * z * z + 2 * q[8] * z + q[9];

/**
 * Fewer triangles for one surface.
 * @param {Float32Array|number[]} positions 3 per vertex
 * @param {Uint32Array|number[]} indices 3 per triangle
 * @param {number} target_tris triangles wanted (an upper bound; locked vertices may keep it higher)
 * @returns {Uint32Array} the triangles kept, on the original vertices
 */
const simplify_indices = (positions, indices, target_tris) => {
	const nv = positions.length / 3;
	const P = (v, k) => positions[v * 3 + k];

	// triangles and which triangles use each vertex
	const tris = Array.from(indices);
	const nt = tris.length / 3;
	const alive = new Uint8Array(nt).fill(1);
	const vert_tris = Array.from({ length: nv }, () => []);
	for (let t = 0; t < nt; t++)
		for (let k = 0; k < 3; k++)
			vert_tris[tris[t * 3 + k]].push(t);

	// places: the copies of one point (a texture seam or hard edge has two or more)
	const place_of = new Int32Array(nv).fill(-1);
	const copies = [];
	{
		const by_key = new Map();
		for (let v = 0; v < nv; v++) {
			if (vert_tris[v].length === 0)
				continue;

			const key = Math.round(P(v, 0) * 1e4) + ',' + Math.round(P(v, 1) * 1e4) + ',' + Math.round(P(v, 2) * 1e4);
			let p = by_key.get(key);
			if (p === undefined) {
				p = copies.length;
				by_key.set(key, p);
				copies.push([]);
			}

			place_of[v] = p;
			copies[p].push(v);
		}
	}

	const np = copies.length;
	// locked: on an open border of the surface or on an edge of more than two triangles (counted between places,
	// so a seam is not a border)
	const locked = new Uint8Array(np);
	{
		const edge_count = new Map();
		for (let t = 0; t < nt; t++) {
			for (let k = 0; k < 3; k++) {
				const a = place_of[tris[t * 3 + k]], b = place_of[tris[t * 3 + (k + 1) % 3]];
				if (a === b)
					continue;

				const key = a < b ? a * np + b : b * np + a;
				edge_count.set(key, (edge_count.get(key) ?? 0) + 1);
			}
		}

		for (const [key, n] of edge_count) {
			if (n === 2)
				continue;

			locked[Math.floor(key / np)] = 1;
			locked[key % np] = 1;
		}
	}

	// a quadric per place from its triangles' planes, weighted by area
	const tri_normal = (a, b, c) => {
		const ux = P(b, 0) - P(a, 0), uy = P(b, 1) - P(a, 1), uz = P(b, 2) - P(a, 2);
		const vx = P(c, 0) - P(a, 0), vy = P(c, 1) - P(a, 1), vz = P(c, 2) - P(a, 2);
		return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
	};

	const Q = Array.from({ length: np }, () => new Array(10).fill(0));
	for (let t = 0; t < nt; t++) {
		const a = tris[t * 3], b = tris[t * 3 + 1], c = tris[t * 3 + 2];
		const n = tri_normal(a, b, c);
		const len = Math.hypot(n[0], n[1], n[2]);
		if (len < 1e-12)
			continue;

		const nx = n[0] / len, ny = n[1] / len, nz = n[2] / len;
		const q = plane_quadric(nx, ny, nz, -(nx * P(a, 0) + ny * P(a, 1) + nz * P(a, 2)), len * 0.5);
		for (const v of [a, b, c])
			for (let i = 0; i < 10; i++)
				Q[place_of[v]][i] += q[i];
	}

	const vert_neighbours = (v) => {
		const out = new Set();
		for (const t of vert_tris[v]) {
			if (!alive[t])
				continue;
			for (let k = 0; k < 3; k++)
				if (tris[t * 3 + k] !== v)
					out.add(tris[t * 3 + k]);
		}
		return out;
	};

	const place_neighbours = (p) => {
		const out = new Set();
		for (const u of copies[p])
			for (const w of vert_neighbours(u))
				if (place_of[w] !== p)
					out.add(place_of[w]);
		return out;
	};

	// moving place a onto place b: every copy of a onto a different copy of b beside it (null: not possible, as when a
	// seam would be pulled off its line onto a point that is not on it)
	const plan = (a, b) => {
		const pairs = [];
		const used = new Set();
		for (const u of copies[a]) {
			if (vert_tris[u].length === 0)
				continue;

			let target = -1;
			for (const w of vert_neighbours(u)) {
				if (place_of[w] === b && !used.has(w)) {
					target = w;
					break;
				}
			}

			if (target < 0)
				return null;

			used.add(target);
			pairs.push([u, target]);
		}

		return pairs.length > 0 ? pairs : null;
	};

	// would moving u onto w fold a triangle over or squash it flat?
	const flips = (u, w) => {
		for (const t of vert_tris[u]) {
			if (!alive[t])
				continue;

			const c = [tris[t * 3], tris[t * 3 + 1], tris[t * 3 + 2]];
			if (c.some(x => place_of[x] === place_of[w]))
				continue;

			const before = tri_normal(c[0], c[1], c[2]);
			const moved = c.map(x => (x === u ? w : x));
			const after = tri_normal(moved[0], moved[1], moved[2]);
			const lb = Math.hypot(...before), la = Math.hypot(...after);
			if (la < lb * 1e-3)
				return true;

			const dot = (before[0] * after[0] + before[1] * after[1] + before[2] * after[2]) / (lb * la);
			if (dot < 0.2)
				return true;
		}

		return false;
	};

	const stamp = new Uint32Array(np);
	const gone = new Uint8Array(np);
	const heap = new Heap();
	const sum = (a, b) => a.map((x, i) => x + b[i]);
	const push_from = (a) => {
		if (locked[a] || gone[a])
			return;

		for (const b of place_neighbours(a)) {
			const v = copies[b][0];
			heap.push([quadric_error(sum(Q[a], Q[b]), P(v, 0), P(v, 1), P(v, 2)), a, b, stamp[a]]);
		}
	};

	for (let p = 0; p < np; p++)
		push_from(p);

	let live = nt;
	while (live > target_tris && heap.size > 0) {
		const [, a, b, s] = heap.pop();
		if (s !== stamp[a] || gone[a] || gone[b])
			continue;

		const pairs = plan(a, b);
		if (pairs === null || pairs.some(([u, w]) => flips(u, w)))
			continue;

		// each copy of a onto its copy of b: triangles with both die, the others take the copy of b
		for (const [u, w] of pairs) {
			for (const t of vert_tris[u]) {
				if (!alive[t])
					continue;

				let has_w = false;
				for (let k = 0; k < 3; k++)
					if (place_of[tris[t * 3 + k]] === b)
						has_w = true;

				if (has_w) {
					alive[t] = 0;
					live--;
					continue;
				}

				for (let k = 0; k < 3; k++)
					if (tris[t * 3 + k] === u)
						tris[t * 3 + k] = w;
				vert_tris[w].push(t);
			}

			vert_tris[u] = [];
		}

		gone[a] = 1;
		Q[b] = sum(Q[b], Q[a]);
		stamp[b]++;
		push_from(b);
		for (const n of place_neighbours(b)) {
			stamp[n]++;
			push_from(n);
		}
	}

	const out = [];
	for (let t = 0; t < nt; t++)
		if (alive[t])
			out.push(tris[t * 3], tris[t * 3 + 1], tris[t * 3 + 2]);

	return Uint32Array.from(out);
};

/**
 * A surface at a lower detail: the same surface with fewer triangles and only the vertices they use.
 * @param {object} s surface as write_glm takes it
 * @param {number} ratio share of the triangles to keep
 * @returns {object}
 */
const simplify_surface = (s, ratio) => {
	const num_tris = s.indices.length / 3;
	// bolts and tags are triangles the game reads; small pieces gain nothing
	if ((s.flags ?? 0) !== 0 || num_tris < 24 || ratio >= 1)
		return s;

	const kept = simplify_indices(s.positions, s.indices, Math.max(8, Math.floor(num_tris * ratio)));
	if (kept.length === s.indices.length || kept.length === 0)
		return s;

	// only the vertices still used, in their old order
	const remap = new Int32Array(s.positions.length / 3).fill(-1);
	let n = 0;
	for (const v of kept)
		if (remap[v] < 0)
			remap[v] = n++;

	const pick = (arr, per) => {
		if (!arr)
			return arr;

		const out = new arr.constructor(n * per);
		for (let v = 0; v < remap.length; v++)
			if (remap[v] >= 0)
				for (let k = 0; k < per; k++)
					out[remap[v] * per + k] = arr[v * per + k];
		return out;
	};

	return {
		...s,
		positions: pick(s.positions, 3),
		normals: pick(s.normals, 3),
		uvs: pick(s.uvs, 2),
		boneIndices: pick(s.boneIndices, 4),
		boneWeights: pick(s.boneWeights, 4),
		indices: Uint32Array.from(kept, v => remap[v])
	};
};

// share of the triangles kept at each level: the game's own players have three
const DEFAULT_LOD_RATIOS = [1, 0.5, 0.25];

/**
 * Every detail level of a mesh: the full surfaces first, then each one with fewer triangles.
 * @param {object[]} surfaces
 * @param {number[]} [ratios]
 * @returns {object[][]}
 */
const build_lods = (surfaces, ratios = DEFAULT_LOD_RATIOS) => ratios.map(r => surfaces.map(s => simplify_surface(s, r)));

module.exports = { simplify_indices, simplify_surface, build_lods, DEFAULT_LOD_RATIOS };
