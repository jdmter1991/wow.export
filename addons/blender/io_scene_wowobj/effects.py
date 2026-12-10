# wow.export - rebuild M2 particle and ribbon emitters in Blender
#
# Reads the "<model>_effects.json" sidecar that wow.export writes next to an
# exported model and creates, per emitter:
#   - an emitter object (an Empty) parented to its bone, carrying the complete
#     original definition as a custom property, so it can be edited and
#     written back out;
#   - a mesh that is refilled on every frame change, so the effect plays and
#     scrubs with the timeline.
#
# The state for a frame is rebuilt from the frames before it, using bone
# matrices recorded once per frame of the scene range ("Rebuild WoW Effects"
# records them again after the action or the frame range changes).

import bpy
import json
import math
import os
import re
from bpy.app.handlers import persistent
from mathutils import Matrix, Vector

from .effects_sim import ParticleSim, RibbonSim, TICK

MAX_WARMUP = 6.0

PROP_ROOT = 'wow_effects'          # on the armature: path of the sidecar
PROP_DEF = 'wow_effect'            # on an emitter object: JSON of the definition
PROP_KIND = 'wow_effect_kind'      # 'particle' or 'ribbon'
PROP_INDEX = 'wow_effect_index'
PROP_MESH = 'wow_effect_mesh'      # on a mesh object: name of its emitter object

# runtime state, rebuilt on demand (never saved in the .blend)
_cache = {}


def _to_linear(c):
    c = max(0.0, c)
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _skin_matrix(armature, bone_name):
    """Armature-space matrix that takes a rest-pose point to its posed place."""
    if not bone_name:
        return Matrix.Identity(4)

    pb = armature.pose.bones.get(bone_name)
    if pb is None:
        return Matrix.Identity(4)

    return pb.matrix @ pb.bone.matrix_local.inverted()


def _sequence_for_action(armature, data):
    """Index and duration (ms) of the M2 sequence the active action came from."""
    ad = armature.animation_data
    action = ad.action if ad else None
    sequences = data['sequences']

    if action is not None:
        m = re.search(r'ID (\d+) variation (\d+)', action.name)
        if m:
            seq_id, var = int(m.group(1)), int(m.group(2))
            for s in sequences:
                if s['id'] == seq_id and s['variation'] == var:
                    return s['index'], float(s['duration'])

    return 0, float(sequences[0]['duration']) if sequences else 0.0


def _view_axes(scene, armature):
    """Camera right / up / forward in the armature's space."""
    view = None
    wm = bpy.context.window_manager
    for window in (wm.windows if wm else []):
        for area in window.screen.areas:
            if area.type == 'VIEW_3D':
                r3d = area.spaces.active.region_3d
                if r3d is not None:
                    view = r3d.view_rotation.to_matrix()
                    break
        if view is not None:
            break

    if view is None and scene.camera is not None:
        view = scene.camera.matrix_world.to_3x3().normalized()

    if view is None:
        # no viewport and no camera (background mode): look along +Y
        view = Matrix(((1.0, 0.0, 0.0), (0.0, 0.0, 1.0), (0.0, -1.0, 0.0)))

    inv = armature.matrix_world.to_3x3().inverted_safe()
    right = (inv @ (view @ Vector((1.0, 0.0, 0.0)))).normalized()
    up = (inv @ (view @ Vector((0.0, 1.0, 0.0)))).normalized()
    forward = (inv @ (view @ Vector((0.0, 0.0, -1.0)))).normalized()
    return right, up, forward


def _load_image(base_dir, tex):
    path = tex.get('file')
    if not path:
        return None

    full = os.path.normpath(os.path.join(base_dir, path))
    if not os.path.isfile(full):
        return None

    try:
        return bpy.data.images.load(full, check_existing=True)
    except RuntimeError:
        return None


def _make_material(name, images, blend, strength):
    """Unlit material: textures times the per-corner colour, blended like the emitter."""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new('ShaderNodeOutputMaterial')
    out.location = (900, 0)
    emission = nt.nodes.new('ShaderNodeEmission')
    emission.location = (450, 120)
    transparent = nt.nodes.new('ShaderNodeBsdfTransparent')
    transparent.location = (450, -120)
    attr = nt.nodes.new('ShaderNodeVertexColor')
    attr.layer_name = 'Col'
    attr.location = (-700, 200)

    color_socket = attr.outputs['Color']
    alpha_socket = attr.outputs['Alpha']

    x = -450
    for image in images:
        if image is None:
            continue

        tex = nt.nodes.new('ShaderNodeTexImage')
        tex.image = image
        tex.location = (x, -250)

        mul = nt.nodes.new('ShaderNodeMixRGB')
        mul.blend_type = 'MULTIPLY'
        mul.inputs['Fac'].default_value = 1.0
        mul.location = (x + 280, 220)
        nt.links.new(color_socket, mul.inputs['Color1'])
        nt.links.new(tex.outputs['Color'], mul.inputs['Color2'])
        color_socket = mul.outputs['Color']

        amul = nt.nodes.new('ShaderNodeMath')
        amul.operation = 'MULTIPLY'
        amul.location = (x + 280, -20)
        nt.links.new(alpha_socket, amul.inputs[0])
        nt.links.new(tex.outputs['Alpha'], amul.inputs[1])
        alpha_socket = amul.outputs['Value']
        x += 320

    nt.links.new(color_socket, emission.inputs['Color'])
    emission.inputs['Strength'].default_value = strength

    if blend in (3, 4):
        # additive: light is added to whatever is behind the quad
        if blend == 4:
            smul = nt.nodes.new('ShaderNodeMath')
            smul.operation = 'MULTIPLY'
            smul.inputs[1].default_value = strength
            smul.location = (250, 260)
            nt.links.new(alpha_socket, smul.inputs[0])
            nt.links.new(smul.outputs['Value'], emission.inputs['Strength'])

        add = nt.nodes.new('ShaderNodeAddShader')
        add.location = (680, 0)
        nt.links.new(emission.outputs['Emission'], add.inputs[0])
        nt.links.new(transparent.outputs['BSDF'], add.inputs[1])
        nt.links.new(add.outputs['Shader'], out.inputs['Surface'])
    else:
        mix = nt.nodes.new('ShaderNodeMixShader')
        mix.location = (680, 0)
        nt.links.new(alpha_socket, mix.inputs['Fac'])
        nt.links.new(transparent.outputs['BSDF'], mix.inputs[1])
        nt.links.new(emission.outputs['Emission'], mix.inputs[2])
        nt.links.new(mix.outputs['Shader'], out.inputs['Surface'])

    # names differ between Blender versions; set what exists
    for attr_name, value in (('blend_method', 'BLEND'), ('shadow_method', 'NONE'), ('surface_render_method', 'BLENDED')):
        try:
            setattr(mat, attr_name, value)
        except (AttributeError, TypeError):
            pass

    mat.use_backface_culling = False
    mat['wow_blend'] = blend
    return mat


def build_effects(armature, sidecar_path, report=None):
    """Create emitter objects and effect meshes for an imported model.
    Returns (emitter objects, list of problems)."""
    with open(sidecar_path, 'r', encoding='utf-8') as f:
        data = json.load(f)

    if data.get('format') != 'wow.export/effects':
        raise ValueError('not a wow.export effects file: ' + sidecar_path)

    base_dir = os.path.dirname(sidecar_path)
    images = {t['index']: _load_image(base_dir, t) for t in data['textures']}
    bones = {b['index']: b for b in data['bones']}

    collection = armature.users_collection[0] if armature.users_collection else bpy.context.scene.collection
    armature[PROP_ROOT] = sidecar_path
    created = []
    problems = []

    def add_emitter(kind, d):
        info = bones.get(d['bone'], {})
        bone_name = info.get('name')
        if not bone_name or bone_name not in armature.data.bones:
            problems.append('%s %d: bone %d (%s) is not in the armature; attached to the armature origin' % (kind, d['index'], d['bone'], bone_name))
            bone_name = None

        name = 'FX_%s%02d_%s' % ('P' if kind == 'particle' else 'R', d['index'], data['model'])
        empty = bpy.data.objects.new(name, None)
        empty.empty_display_type = 'SPHERE' if kind == 'particle' else 'SINGLE_ARROW'
        empty.empty_display_size = 0.05
        collection.objects.link(empty)
        empty.parent = armature
        if bone_name is not None:
            empty.parent_type = 'BONE'
            empty.parent_bone = bone_name

        # authored position is in model (= armature) space
        bpy.context.view_layer.update()
        empty.matrix_world = armature.matrix_world @ Matrix.Translation(Vector(d['position']))

        empty[PROP_KIND] = kind
        empty[PROP_INDEX] = d['index']
        empty[PROP_DEF] = json.dumps(d)
        empty['wow_bone'] = bone_name or ''

        mesh = bpy.data.meshes.new(name + '_mesh')
        mesh_obj = bpy.data.objects.new(name + '_mesh', mesh)
        collection.objects.link(mesh_obj)
        mesh_obj.parent = armature
        mesh_obj[PROP_MESH] = empty.name
        mesh_obj.hide_select = True

        if kind == 'particle':
            tex_indices = d['textures'][:3]
            blend = d['blendingType'] if d['blendingType'] <= 7 else 2
            strength = 1.0
            if d['multiTexture']:
                strength = 4.0 if (d['flags'] & 0x20000000) else 2.0
        else:
            tex_indices = d['textures'][:1]
            mat_index = d['materials'][0] if d['materials'] else -1
            blend = data['materials'][mat_index]['blendingMode'] if 0 <= mat_index < len(data['materials']) else 4
            blend = blend if blend <= 7 else 4
            strength = 1.0

        tex_images = []
        for t in tex_indices:
            image = images.get(t)
            if image is None:
                problems.append('%s %d: texture %d was not found next to the model' % (kind, d['index'], t))
            tex_images.append(image)

        mesh.materials.append(_make_material(name + '_mat', tex_images, blend, strength))
        created.append(empty)

    for d in data['particles']:
        add_emitter('particle', d)
        if d['geometryModel'] or d['recursionModel']:
            problems.append('particle %d: model / recursive particles are kept as data only' % d['index'])
        if d['emitterType'] not in (1, 2, 3):
            problems.append('particle %d: emitter type %d is not simulated' % (d['index'], d['emitterType']))
        if d['multiTexture']:
            problems.append('particle %d: the scrolling of texture layers 2 and 3 is not rebuilt in Blender' % d['index'])

    for d in data['ribbons']:
        add_emitter('ribbon', d)

    for issue in data.get('issues', []):
        problems.append('export: ' + issue)

    _cache.pop(armature.name, None)
    bake_cache(armature)
    update_armature(bpy.context.scene, armature)

    if report:
        for line in problems:
            report({'WARNING'}, line)

    return created, problems


def _collect(armature):
    """Emitter objects of an armature, in emitter order."""
    out = [obj for obj in armature.children if PROP_DEF in obj.keys()]
    return sorted(out, key=lambda o: (o[PROP_KIND], o[PROP_INDEX]))


def bake_cache(armature, scene=None):
    """Record the emitter bone matrices for every frame of the scene range and
    (re)create the simulators from the definitions stored on the emitters."""
    scene = scene or bpy.context.scene
    path = armature.get(PROP_ROOT)
    if not path or not os.path.isfile(path):
        return None

    with open(path, 'r', encoding='utf-8') as f:
        data = json.load(f)

    emitters = []
    for obj in _collect(armature):
        d = json.loads(obj[PROP_DEF])
        sim = ParticleSim(d) if obj[PROP_KIND] == 'particle' else RibbonSim(d)
        mesh_obj = next((c for c in armature.children if c.get(PROP_MESH) == obj.name), None)
        emitters.append({'obj': obj.name, 'mesh': mesh_obj.name if mesh_obj else None, 'sim': sim, 'bone': obj.get('wow_bone') or None})

    seq, duration = _sequence_for_action(armature, data)

    frames = {}
    current = scene.frame_current
    bone_names = sorted({e['bone'] for e in emitters if e['bone']})
    for frame in range(scene.frame_start, scene.frame_end + 1):
        scene.frame_set(frame)
        frames[frame] = {name: _skin_matrix(armature, name).copy() for name in bone_names}

    scene.frame_set(current)

    max_life = max([e['sim'].max_life for e in emitters] + [TICK])
    state = {
        'emitters': emitters, 'frames': frames, 'seq': seq, 'duration': duration,
        'loops': data['globalSequences'], 'warmup': min(MAX_WARMUP, max_life),
        'last_tick': None, 'clock': None,
        'range': (scene.frame_start, scene.frame_end)
    }

    _cache[armature.name] = state
    return state


def _matrix_at(state, frame, bone):
    if bone is None:
        return Matrix.Identity(4)

    lo, hi = state['range']
    span = hi - lo + 1
    f = lo + ((frame - lo) % span) if span > 0 else lo
    return state['frames'].get(f, {}).get(bone, Matrix.Identity(4))


def update_armature(scene, armature):
    """Advance (or rebuild) the simulation to the current frame and refill the meshes."""
    state = _cache.get(armature.name)
    if state is None:
        return

    fps = scene.render.fps / scene.render.fps_base
    target = (scene.frame_current - scene.frame_start) / fps
    target_tick = int(round(target / TICK))
    duration_s = state['duration'] / 1000.0

    def run_tick(tick):
        t = tick * TICK
        if duration_s > 0:
            t = math.fmod(t, duration_s)
            if t < 0:
                t += duration_s

        frame = scene.frame_start + int(round(tick * TICK * fps))
        state['clock']['global_ms'] = max(0.0, tick * TICK * 1000.0)
        for e in state['emitters']:
            e['sim'].step(tick, state['seq'], t * 1000.0, state['clock'], _matrix_at(state, frame, e['bone']))

    last = state['last_tick']
    if last is not None and 0 <= target_tick - last <= 30:
        for tick in range(last + 1, target_tick + 1):
            run_tick(tick)
    else:
        # a jump on the timeline: replay the seconds that lead up to this frame
        state['clock'] = {'global_ms': 0.0, 'loops': state['loops']}
        for e in state['emitters']:
            e['sim'].reset()

        ticks = int(math.ceil(state['warmup'] / TICK))
        for tick in range(target_tick - ticks + 1, target_tick + 1):
            run_tick(tick)

    state['last_tick'] = target_tick

    right, up, forward = _view_axes(scene, armature)
    live = 0
    for e in state['emitters']:
        mesh_obj = bpy.data.objects.get(e['mesh']) if e['mesh'] else None
        if mesh_obj is None:
            continue

        verts, uvs, colors = e['sim'].build(right, up, forward)
        mesh = mesh_obj.data
        mesh.clear_geometry()
        n = len(verts) // 4
        live += n
        if n == 0:
            continue

        faces = [(i * 4, i * 4 + 1, i * 4 + 2, i * 4 + 3) for i in range(n)]
        mesh.from_pydata([tuple(v) for v in verts], [], faces)
        uv_layer = mesh.uv_layers.new(name='UVMap')
        uv_layer.data.foreach_set('uv', [c for uv in uvs for c in uv])
        col_layer = mesh.color_attributes.new(name='Col', type='FLOAT_COLOR', domain='CORNER')
        # emitter colours are authored as display (sRGB) values; colour attributes are linear
        col_layer.data.foreach_set('color', [v for col in colors for v in (_to_linear(col[0]), _to_linear(col[1]), _to_linear(col[2]), col[3])])
        mesh.update()

    armature['wow_effects_live_quads'] = live


@persistent
def _on_frame_change(scene, depsgraph=None):
    for obj in scene.objects:
        if obj.type == 'ARMATURE' and PROP_ROOT in obj.keys() and obj.name in _cache:
            try:
                update_armature(scene, obj)
            except Exception as e:  # never break playback
                print('wow.export effects: update failed for %s: %s' % (obj.name, e))


def find_sidecar(model_path):
    """Path of the effects sidecar that belongs to an exported model file, or None."""
    path = os.path.splitext(model_path)[0] + '_effects.json'
    return path if os.path.isfile(path) else None


def _set_blended(mat):
    # names differ between Blender versions; set what exists
    for attr_name, value in (('blend_method', 'BLEND'), ('shadow_method', 'NONE'), ('surface_render_method', 'BLENDED')):
        try:
            setattr(mat, attr_name, value)
        except (AttributeError, TypeError):
            pass


def apply_gltf_blend_modes(objects):
    """glTF cannot say "additive". The exporter stores the M2 blend mode in the material
    extras (wowBlendMode); rebuild additive materials as unlit light added to the background.
    Returns the number of materials changed."""
    changed = 0
    seen = set()
    for obj in objects:
        if obj.type != 'MESH':
            continue

        for slot in obj.material_slots:
            mat = slot.material
            if mat is None or mat.name in seen:
                continue

            seen.add(mat.name)
            blend = mat.get('wowBlendMode')
            if blend not in (3, 4) or mat.get('wow_blend_applied') or not mat.use_nodes:
                continue

            nt = mat.node_tree
            tex = next((n for n in nt.nodes if n.type == 'TEX_IMAGE' and n.image is not None), None)
            out = next((n for n in nt.nodes if n.type == 'OUTPUT_MATERIAL'), None)
            if tex is None or out is None:
                continue

            emission = nt.nodes.new('ShaderNodeEmission')
            emission.location = (tex.location.x + 350, tex.location.y + 300)
            nt.links.new(tex.outputs['Color'], emission.inputs['Color'])
            if blend == 4:
                # "add" weights the colour by the texture alpha, "no alpha add" does not
                nt.links.new(tex.outputs['Alpha'], emission.inputs['Strength'])

            transparent = nt.nodes.new('ShaderNodeBsdfTransparent')
            transparent.location = (emission.location.x, emission.location.y - 140)
            add = nt.nodes.new('ShaderNodeAddShader')
            add.location = (emission.location.x + 220, emission.location.y)
            nt.links.new(emission.outputs['Emission'], add.inputs[0])
            nt.links.new(transparent.outputs['BSDF'], add.inputs[1])
            nt.links.new(add.outputs['Shader'], out.inputs['Surface'])

            _set_blended(mat)
            mat.use_backface_culling = False
            mat['wow_blend_applied'] = True
            changed += 1

    return changed


def import_for_model(model_path, objects, report=None):
    """Build effects for a model that was just imported, when it has a sidecar.
    `objects` are the objects the import created."""
    try:
        apply_gltf_blend_modes(objects)
    except Exception as e:
        if report:
            report({'WARNING'}, 'Additive materials not rebuilt: %s' % e)

    sidecar = find_sidecar(model_path)
    if sidecar is None:
        return None

    armature = next((o for o in objects if o.type == 'ARMATURE'), None)
    if armature is None:
        if report:
            report({'WARNING'}, 'Effects file found but the import created no armature: ' + sidecar)
        return None

    return build_effects(armature, sidecar, report)


class WOWEXPORT_OT_import_effects(bpy.types.Operator):
    """Rebuild the particle and ribbon effects of an imported WoW model from its _effects.json file"""
    bl_idname = 'wowexport.import_effects'
    bl_label = 'Import WoW Effects'
    bl_options = {'REGISTER', 'UNDO'}

    filepath: bpy.props.StringProperty(subtype='FILE_PATH')
    filter_glob: bpy.props.StringProperty(default='*_effects.json', options={'HIDDEN'})

    def invoke(self, context, event):
        context.window_manager.fileselect_add(self)
        return {'RUNNING_MODAL'}

    def execute(self, context):
        armature = context.object if context.object and context.object.type == 'ARMATURE' else None
        if armature is None:
            armature = next((o for o in context.selected_objects if o.type == 'ARMATURE'), None)
        if armature is None:
            armature = next((o for o in context.scene.objects if o.type == 'ARMATURE'), None)
        if armature is None:
            self.report({'ERROR'}, 'Import the model first: no armature found')
            return {'CANCELLED'}

        try:
            created, problems = build_effects(armature, self.filepath, self.report)
        except Exception as e:
            self.report({'ERROR'}, 'Could not import effects: %s' % e)
            return {'CANCELLED'}

        self.report({'INFO'}, 'Created %d emitter(s), %d warning(s)' % (len(created), len(problems)))
        return {'FINISHED'}


class WOWEXPORT_OT_rebuild_effects(bpy.types.Operator):
    """Re-read the emitter definitions and the armature animation (use after editing an emitter, or changing the action or the frame range)"""
    bl_idname = 'wowexport.rebuild_effects'
    bl_label = 'Rebuild WoW Effects'
    bl_options = {'REGISTER'}

    def execute(self, context):
        count = 0
        for obj in context.scene.objects:
            if obj.type == 'ARMATURE' and PROP_ROOT in obj.keys():
                if bake_cache(obj, context.scene) is not None:
                    update_armature(context.scene, obj)
                    count += 1

        self.report({'INFO'}, 'Rebuilt effects for %d model(s)' % count)
        return {'FINISHED'}


class WOWEXPORT_OT_export_effects(bpy.types.Operator):
    """Write the (possibly edited) emitter definitions of the active armature to an _effects.json file"""
    bl_idname = 'wowexport.export_effects'
    bl_label = 'Export WoW Effects'
    bl_options = {'REGISTER'}

    filepath: bpy.props.StringProperty(subtype='FILE_PATH')

    def invoke(self, context, event):
        armature = context.object
        if armature and PROP_ROOT in armature.keys():
            self.filepath = armature[PROP_ROOT]

        context.window_manager.fileselect_add(self)
        return {'RUNNING_MODAL'}

    def execute(self, context):
        armature = context.object
        if armature is None or PROP_ROOT not in armature.keys():
            self.report({'ERROR'}, 'Select an armature that has WoW effects')
            return {'CANCELLED'}

        with open(armature[PROP_ROOT], 'r', encoding='utf-8') as f:
            data = json.load(f)

        particles, ribbons = [], []
        for obj in _collect(armature):
            (particles if obj[PROP_KIND] == 'particle' else ribbons).append(json.loads(obj[PROP_DEF]))

        data['particles'] = particles
        data['ribbons'] = ribbons
        with open(self.filepath, 'w', encoding='utf-8') as f:
            json.dump(data, f, indent='\t')

        self.report({'INFO'}, 'Wrote %d particle and %d ribbon emitter(s)' % (len(particles), len(ribbons)))
        return {'FINISHED'}


classes = (WOWEXPORT_OT_import_effects, WOWEXPORT_OT_rebuild_effects, WOWEXPORT_OT_export_effects)


def register():
    for cls in classes:
        bpy.utils.register_class(cls)

    if _on_frame_change not in bpy.app.handlers.frame_change_post:
        bpy.app.handlers.frame_change_post.append(_on_frame_change)


def unregister():
    if _on_frame_change in bpy.app.handlers.frame_change_post:
        bpy.app.handlers.frame_change_post.remove(_on_frame_change)

    for cls in reversed(classes):
        bpy.utils.unregister_class(cls)
