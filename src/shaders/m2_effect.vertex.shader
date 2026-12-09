#version 300 es
precision highp float;

// particle and ribbon quads, already expanded on the CPU in model space
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec2 a_texcoord;
layout(location = 2) in vec4 a_color;
layout(location = 3) in vec2 a_texcoord2;
layout(location = 4) in vec2 a_texcoord3;

uniform mat4 u_view_matrix;
uniform mat4 u_projection_matrix;
uniform mat4 u_model_matrix;

out vec2 v_texcoord;
out vec2 v_texcoord2;
out vec2 v_texcoord3;
out vec4 v_color;

void main() {
	v_texcoord = a_texcoord;
	v_texcoord2 = a_texcoord2;
	v_texcoord3 = a_texcoord3;
	v_color = a_color;
	gl_Position = u_projection_matrix * u_view_matrix * u_model_matrix * vec4(a_position, 1.0);
}
