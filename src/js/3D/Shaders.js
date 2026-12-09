/*!
	wow.export (https://github.com/Kruithne/wow.export)
	Authors: Kruithne <kruithne@gmail.com>
	License: MIT
*/

const fs = require('fs');
const path = require('path');
const constants = require('../constants');
const log = require('../log');
const ShaderProgram = require('./gl/ShaderProgram');

const SHADER_MANIFEST = {
	m2: { vert: 'm2.vertex.shader', frag: 'm2.fragment.shader' },
	m2_effect: { vert: 'm2_effect.vertex.shader', frag: 'm2_effect.fragment.shader' },
	wmo: { vert: 'wmo.vertex.shader', frag: 'wmo.fragment.shader' },
	adt: { vert: 'adt.vertex.shader', frag: 'adt.fragment.shader' },
	adt_old: { vert: 'adt.vertex.shader', frag: 'adt.fragment.old.shader' },
	char: { vert: 'char.vertex.shader', frag: 'char.fragment.shader' },
	mpv_terrain: { vert: 'mpv_terrain.vertex.shader', frag: 'mpv_terrain.fragment.shader' },
	mpv_terrain_wire: { vert: 'mpv_terrain.vertex.shader', frag: 'mpv_terrain_wire.fragment.shader' },
	mpv_terrain_minimap: { vert: 'mpv_terrain_tex.vertex.shader', frag: 'mpv_terrain_minimap.fragment.shader' },
	mpv_terrain_full: { vert: 'mpv_terrain_full.vertex.shader', frag: 'mpv_terrain_full.fragment.shader' },
	mpv_terrain_full_legacy: { vert: 'mpv_terrain_full.vertex.shader', frag: 'mpv_terrain_full_legacy.fragment.shader' },
	mpv_m2: { vert: 'mpv_m2.vertex.shader', frag: 'mpv_m2.fragment.shader' },
	mpv_liquid: { vert: 'mpv_liquid.vertex.shader', frag: 'mpv_liquid.fragment.shader' },
	mpv_wmo: { vert: 'mpv_wmo.vertex.shader', frag: 'mpv_wmo.fragment.shader' },
	mpv_sky: { vert: 'mpv_sky.vertex.shader', frag: 'mpv_sky.fragment.shader' }
};

// cached shader source text
const source_cache = new Map();

// active shader programs grouped by shader name
// Map<name, Set<ShaderProgram>>
const active_programs = new Map();

/**
 * Process #include "filename" directives in shader source
 * @param {string} source
 * @param {string} shader_path
 * @returns {string}
 */
function process_includes(source, shader_path) {
	return source.replace(/^#include\s+"([^"]+)"\s*$/gm, (match, file) => {
		const include_path = path.join(shader_path, file);
		return fs.readFileSync(include_path, 'utf8');
	});
}

/**
 * Load shader source from disk (cached)
 * @param {string} name
 * @returns {{ vert: string, frag: string }}
 */
function get_source(name) {
	if (source_cache.has(name))
		return source_cache.get(name);

	const manifest = SHADER_MANIFEST[name];
	if (!manifest)
		throw new Error(`Unknown shader: ${name}`);

	const shader_path = constants.SHADER_PATH;
	const vert = process_includes(fs.readFileSync(path.join(shader_path, manifest.vert), 'utf8'), shader_path);
	const frag = process_includes(fs.readFileSync(path.join(shader_path, manifest.frag), 'utf8'), shader_path);

	const sources = { vert, frag };
	source_cache.set(name, sources);
	return sources;
}

/**
 * Create and register a shader program
 * @param {GLContext} ctx
 * @param {string} name
 * @returns {ShaderProgram}
 */
function create_program(ctx, name) {
	const sources = get_source(name);
	const program = new ShaderProgram(ctx, sources.vert, sources.frag);

	if (!program.is_valid())
		throw new Error(`Failed to compile shader: ${name}`);

	// track for hot-reload
	program._shader_name = name;

	if (!active_programs.has(name))
		active_programs.set(name, new Set());

	active_programs.get(name).add(program);

	return program;
}

/**
 * Unregister a shader program (call on dispose)
 * @param {ShaderProgram} program
 */
function unregister(program) {
	const name = program._shader_name;
	if (!name)
		return;

	const programs = active_programs.get(name);
	if (programs)
		programs.delete(program);
}

/**
 * Reload all shaders from disk
 */
function reload_all() {
	log.write('Reloading all shaders...');

	// clear source cache to force re-read from disk
	source_cache.clear();

	let success_count = 0;
	let fail_count = 0;

	for (const [name, programs] of active_programs) {
		if (programs.size === 0)
			continue;

		try {
			const sources = get_source(name);

			for (const program of programs) {
				if (program.recompile(sources.vert, sources.frag)) {
					success_count++;
				} else {
					fail_count++;
					log.write(`Failed to recompile shader program: ${name}`);
				}
			}
		} catch (e) {
			fail_count += programs.size;
			log.write(`Failed to reload shader source: ${name} - ${e.message}`);
		}
	}

	log.write(`Shader reload complete: ${success_count} succeeded, ${fail_count} failed`);
}

/**
 * Get count of active programs for a shader
 * @param {string} name
 * @returns {number}
 */
function get_program_count(name) {
	const programs = active_programs.get(name);
	return programs ? programs.size : 0;
}

/**
 * Get total count of all active programs
 * @returns {number}
 */
function get_total_program_count() {
	let count = 0;
	for (const programs of active_programs.values())
		count += programs.size;

	return count;
}

module.exports = {
	SHADER_MANIFEST,
	get_source,
	create_program,
	unregister,
	reload_all,
	get_program_count,
	get_total_program_count
};
