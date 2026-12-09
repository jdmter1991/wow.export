#version 300 es
precision highp float;

in vec2 v_texcoord;
in vec4 v_color;

uniform sampler2D u_texture1;
uniform sampler2D u_texture2;
uniform sampler2D u_texture3;
uniform int u_texture_count;
uniform int u_blend_mode;   // M2 blend value (0..7)
uniform float u_alpha_test;

out vec4 frag_color;

void main() {
	// effects are unlit: texture times the emitter colour, nothing else
	vec4 tex = texture(u_texture1, v_texcoord);

	if (u_texture_count > 1)
		tex *= texture(u_texture2, v_texcoord);

	if (u_texture_count > 2)
		tex *= texture(u_texture3, v_texcoord);

	vec4 color = tex * v_color;

	if (u_blend_mode == 1 && color.a < u_alpha_test)
		discard;

	// keep fully transparent texels of blended effects out of the depth and colour buffers
	if (u_blend_mode >= 2 && color.a <= 0.0 && u_blend_mode != 3)
		discard;

	frag_color = color;
}
