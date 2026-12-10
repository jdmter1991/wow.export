#version 300 es
precision highp float;

in vec2 v_texcoord;
in vec2 v_texcoord2;
in vec2 v_texcoord3;
in vec4 v_color;

uniform sampler2D u_texture1;
uniform sampler2D u_texture2;
uniform sampler2D u_texture3;
uniform int u_texture_count;
uniform int u_multi_texture;  // 1: three scrolling layers
uniform float u_multi_scale;  // 2 or 4
uniform int u_multi_colors;   // 2 or 3 layers contribute colour
uniform int u_blend_mode;   // M2 blend value (0..7)
uniform float u_alpha_test;
uniform float u_gain; // brightness of additive effects

out vec4 frag_color;

void main() {
	// effects are unlit: texture times the emitter colour, nothing else
	vec4 tex = texture(u_texture1, v_texcoord);

	if (u_multi_texture == 1) {
		// layers 2 and 3 scroll over the quad; all alphas multiply
		vec4 t2 = texture(u_texture2, v_texcoord2);
		vec4 t3 = texture(u_texture3, v_texcoord3);
		vec3 rgb = tex.rgb * t2.rgb;
		if (u_multi_colors == 3)
			rgb *= t3.rgb;

		tex = vec4(rgb * u_multi_scale, tex.a * t2.a * t3.a);
	} else {
		if (u_texture_count > 1)
			tex *= texture(u_texture2, v_texcoord);

		if (u_texture_count > 2)
			tex *= texture(u_texture3, v_texcoord);
	}

	vec4 color = tex * v_color;

	if (u_blend_mode == 1 && color.a < u_alpha_test)
		discard;

	// keep fully transparent texels of blended effects out of the depth and colour buffers
	if (u_blend_mode >= 2 && color.a <= 0.0 && u_blend_mode != 3)
		discard;

	// Additive modes are drawn with a (ONE, ONE) blend. The preview canvas is
	// transparent, so the glow also has to add opacity or it would only be
	// visible where it overlaps the model.
	if (u_blend_mode == 4) {
		vec3 rgb = color.rgb * color.a * u_gain;
		color = vec4(rgb, min(1.0, max(rgb.r, max(rgb.g, rgb.b))));
	} else if (u_blend_mode == 3) {
		vec3 rgb = color.rgb * u_gain;
		color = vec4(rgb, min(1.0, max(rgb.r, max(rgb.g, rgb.b))));
	}

	frag_color = color;
}
