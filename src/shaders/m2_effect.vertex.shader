#version 300 es
precision highp float;

// particle and ribbon quads, already expanded on the CPU in model space
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec2 a_texcoord;
layout(location = 2) in vec4 a_color;

uniform mat4 u_view_matrix;
uniform mat4 u_projection_matrix;
uniform mat4 u_model_matrix;

out vec2 v_texcoord;
out vec4 v_color;

void main() {
	v_texcoord = a_texcoord;
	v_color = a_color;
	gl_Position = u_projection_matrix * u_view_matrix * u_model_matrix * vec4(a_position, 1.0);
}
