# wow.export - simulation of M2 particle and ribbon emitters (Blender side)
#
# Mirrors the simulation in wow.export (src/js/3D/effects/M2EffectsRuntime.js):
# fixed 1/60 s ticks and deterministic random numbers. Works in WoW model
# space (Z up), which is also Blender's space once a glTF export is imported.
# No bpy in here; only mathutils.

import math
from mathutils import Matrix, Vector

TICK = 1.0 / 60.0
MAX_PARTICLES = 4096
COMPRESSED_GRAVITY_SCALE = 0.04238648

F_VELOCITY_ORIENT = 0x4
F_WORLD_SPACE = 0x10
F_INHERIT_BONE_SCALE = 0x20
F_HEMISPHERE_UP = 0x100
F_NEGATE_SPIN = 0x200
F_CLAMP_TAIL = 0x400
F_XY_QUAD = 0x1000
F_RANDOM_TEXTURE = 0x10000
F_HEAD = 0x20000
F_TAIL = 0x40000
F_UNSCALED_VARIATION = 0x80000
F_RANDOM_FLIPBOOK = 0x200000


def hash3(a, b, c):
    h = 0x811C9DC5
    for v in (a, b, c):
        h = ((h ^ (v & 0xFFFFFFFF)) * 0x01000193) & 0xFFFFFFFF
    return h ^ (h >> 15)


class Rng:
    """mulberry32"""
    def __init__(self, seed):
        self.a = seed & 0xFFFFFFFF

    def next(self):
        self.a = (self.a + 0x6D2B79F5) & 0xFFFFFFFF
        t = self.a
        t = ((t ^ (t >> 15)) * (t | 1)) & 0xFFFFFFFF
        t ^= (t + (((t ^ (t >> 7)) * (t | 61)) & 0xFFFFFFFF)) & 0xFFFFFFFF
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0

    def r11(self):
        return self.next() * 2.0 - 1.0


def sample_track(track, seq, time_ms, clock, fallback):
    if not track or not track['timestamps']:
        return fallback

    gs = track['globalSequence']
    t = time_ms
    if 0 <= gs < len(clock['loops']):
        times = track['timestamps'][0]
        values = track['values'][0]
        loop = clock['loops'][gs]
        t = clock['global_ms'] % loop if loop > 0 else 0
    else:
        times = track['timestamps'][seq] if seq < len(track['timestamps']) else []
        values = track['values'][seq] if seq < len(track['values']) else []
        if not times:
            times = track['timestamps'][0]
            values = track['values'][0]

    n = min(len(times), len(values))
    if n == 0:
        return fallback
    if n == 1 or t <= times[0]:
        return values[0]
    if t >= times[n - 1]:
        return values[n - 1]

    lo, hi = 0, n - 1
    while hi - lo > 1:
        mid = (lo + hi) >> 1
        if times[mid] <= t:
            lo = mid
        else:
            hi = mid

    v1 = values[lo]
    if track['interpolation'] == 0:
        return v1

    v2 = values[hi]
    span = times[hi] - times[lo]
    f = (t - times[lo]) / span if span > 0 else 0
    if isinstance(v1, (int, float)):
        return v1 + (v2 - v1) * f
    return [a + (b - a) * f for a, b in zip(v1, v2)]


def track_max(track, fallback):
    best = None
    if track:
        for values in track['values']:
            for v in values:
                if isinstance(v, (int, float)) and (best is None or v > best):
                    best = v
    return fallback if best is None else best


def sample_part(pt, t, fallback):
    if not pt or not pt['values']:
        return fallback
    times, values = pt['times'], pt['values']
    n = len(values)
    if n == 1 or t <= times[0]:
        return values[0]
    if t >= times[n - 1]:
        return values[n - 1]
    for i in range(1, n):
        if t < times[i]:
            span = times[i] - times[i - 1]
            f = (t - times[i - 1]) / span if span > 0 else 0
            a, b = values[i - 1], values[i]
            if isinstance(a, (int, float)):
                return a + (b - a) * f
            return [x + (y - x) * f for x, y in zip(a, b)]
    return values[n - 1]


def sample_part_step(pt, t):
    if not pt or not pt['values']:
        return 0
    v = pt['values'][0]
    for i in range(1, len(pt['values'])):
        if t >= pt['times'][i]:
            v = pt['values'][i]
        else:
            break
    return v


class ParticleSim:
    def __init__(self, d):
        self.d = d
        self.index = d['index']
        self.flags = d['flags']
        self.rows = max(1, d['textureRows'])
        self.cols = max(1, d['textureCols'])
        self.cells = self.rows * self.cols
        self.bone_local = (self.flags & F_WORLD_SPACE) == 0
        tail = (self.flags & F_TAIL) != 0 or d['headOrTail'] in (1, 2)
        self.draw_tail = tail
        self.draw_head = (self.flags & F_HEAD) != 0 or d['headOrTail'] == 2 or not tail
        self.max_life = max(0.0, track_max(d['tracks']['lifespan'], 0) + abs(d['lifespanVary']))
        self.particles = []
        self.acc = 0.0
        self.skipped = 0
        self.matrix = Matrix.Identity(4)
        self.scale = 1.0

    def reset(self):
        self.particles = []
        self.acc = 0.0

    def step(self, tick, seq, time_ms, clock, m):
        d = self.d
        tr = d['tracks']
        self.matrix = m
        bone_scale = m.col[0].xyz.length or 1.0
        self.scale = math.sqrt(bone_scale) if (self.flags & F_INHERIT_BONE_SCALE) else 1.0

        g = sample_track(tr['gravity'], seq, time_ms, clock, 0)
        if d['compressedGravity']:
            raw = int(g) & 0xFFFFFFFF
            x = raw & 0xFF
            y = (raw >> 8) & 0xFF
            z = (raw >> 16) & 0xFFFF
            x = x - 256 if x > 127 else x
            y = y - 256 if y > 127 else y
            z = z - 65536 if z > 32767 else z
            dx, dy = x / 128.0, y / 128.0
            dz = math.sqrt(max(0.0, 1.0 - (dx * dx + dy * dy)))
            mag = z * COMPRESSED_GRAVITY_SCALE
            if mag < 0:
                dz, mag = -dz, -mag
            grav = Vector((dx * mag, dy * mag, dz * mag))
        else:
            grav = Vector((0.0, 0.0, -g))

        drag = d['drag']
        alive = []
        for p in self.particles:
            p['age'] += TICK
            if p['age'] >= p['life']:
                continue
            p['vel'] += grav * TICK
            k = math.exp(-drag * p['age']) * TICK if drag != 0 else TICK
            p['pos'] += p['vel'] * k
            alive.append(p)
        self.particles = alive

        enabled = True
        if tr['enabled'] and tr['enabled']['timestamps']:
            enabled = sample_track(tr['enabled'], seq, time_ms, clock, 1) != 0

        life_base = sample_track(tr['lifespan'], seq, time_ms, clock, 0)
        if not enabled or life_base <= 0 or d['emitterType'] not in (1, 2, 3):
            self.acc = 0.0
            return

        rate = sample_track(tr['emissionRate'], seq, time_ms, clock, 0)
        if d['emissionRateVary'] != 0:
            rate += d['emissionRateVary'] * Rng(hash3(self.index + 1, tick, 0x7FFF)).r11()
        if rate <= 0:
            return

        self.acc += rate * TICK
        spawn = int(self.acc)
        if spawn <= 0:
            return
        self.acc -= spawn

        speed_base = sample_track(tr['emissionSpeed'], seq, time_ms, clock, 0)
        speed_var = sample_track(tr['speedVariation'], seq, time_ms, clock, 0)
        vertical = sample_track(tr['verticalRange'], seq, time_ms, clock, 0)
        horizontal = sample_track(tr['horizontalRange'], seq, time_ms, clock, 0)
        length = sample_track(tr['emissionAreaLength'], seq, time_ms, clock, 0)
        width = sample_track(tr['emissionAreaWidth'], seq, time_ms, clock, 0)
        z_source = d.get('zSourceOverride')
        if z_source is None:
            z_source = sample_track(tr['zSource'], seq, time_ms, clock, 0)

        up_axis = Vector((0.0, 0.0, 1.0))
        rot = m.to_3x3()
        for s in range(spawn):
            if len(self.particles) >= MAX_PARTICLES:
                self.skipped += spawn - s
                break

            rnd = Rng(hash3(self.index + 1, tick, s))

            if d['emitterType'] == 2:
                radius = length + (width - length) * rnd.next()
                polar = vertical * rnd.r11()
                azimuth = horizontal * rnd.r11()
                cp = math.cos(polar)
                direction = Vector((cp * math.cos(azimuth), cp * math.sin(azimuth), math.sin(polar)))
                local = direction * radius
                if z_source > 0.001:
                    o = local - Vector((0.0, 0.0, z_source))
                    direction = o.normalized() if o.length > 0 else up_axis.copy()
                elif self.flags & F_HEMISPHERE_UP:
                    direction = up_axis.copy()
            else:
                pts = d['splinePoints']
                if d['emitterType'] == 3 and len(pts) > 1:
                    f = rnd.next() * (len(pts) - 1)
                    i0 = min(len(pts) - 2, int(f))
                    local = Vector(pts[i0]).lerp(Vector(pts[i0 + 1]), f - i0)
                else:
                    local = Vector((rnd.r11() * length * 0.5, rnd.r11() * width * 0.5, 0.0))

                if z_source > 0.001:
                    o = local - Vector((0.0, 0.0, z_source))
                    direction = o.normalized() if o.length > 0 else up_axis.copy()
                else:
                    polar = vertical * rnd.r11()
                    azimuth = horizontal * rnd.r11()
                    sp = math.sin(polar)
                    direction = Vector((math.cos(azimuth) * sp, math.sin(azimuth) * sp, math.cos(polar)))

            speed = speed_base * (1.0 + speed_var * rnd.r11())
            pos = Vector(d['position']) + local
            vel = direction * speed
            if not self.bone_local:
                pos = m @ pos
                vel = rot @ vel

            life = max(TICK, life_base + d['lifespanVary'] * rnd.r11())
            sv = rnd.r11()
            sx = max(0.0, 1.0 + d['scaleVary'][0] * sv)
            sy = max(0.0, 1.0 + d['scaleVary'][1] * rnd.r11()) if (self.flags & F_UNSCALED_VARIATION) else sx
            spin0 = d['baseSpin'] + d['baseSpinVary'] * rnd.r11()
            spin_rate = d['spin'] + d['spinVary'] * rnd.r11()
            if (self.flags & F_NEGATE_SPIN) and rnd.next() < 0.5:
                spin_rate = -spin_rate
            cell = int(rnd.next() * self.cells) if (self.flags & (F_RANDOM_TEXTURE | F_RANDOM_FLIPBOOK)) else 0

            self.particles.append({
                'pos': pos, 'vel': vel, 'age': (TICK * s) / spawn, 'life': life,
                'sx': sx, 'sy': sy, 'spin0': spin0, 'spin': spin_rate, 'cell': cell
            })

    def build(self, right, up, forward):
        """Returns (verts, uvs, colors): four entries per quad."""
        d = self.d
        m = self.matrix
        rot = m.to_3x3()
        verts, uvs, colors = [], [], []
        color_mult = d['colorMult']
        alpha_mult = d['alphaMult']

        ax, bx = right, up
        if self.flags & F_XY_QUAD:
            ax = (rot @ Vector((1.0, 0.0, 0.0))).normalized()
            bx = (rot @ Vector((0.0, 1.0, 0.0))).normalized()

        order = self.particles
        if d['blendingType'] == 2 and len(order) > 1:
            order = sorted(order, key=lambda p: -((m @ p['pos']) if self.bone_local else p['pos']).dot(forward))

        for p in order:
            t = min(1.0, p['age'] / p['life']) if p['life'] > 0 else 0.0
            c = sample_part(d['colorTrack'], t, [255.0, 255.0, 255.0])
            a = sample_part(d['alphaTrack'], t, 1.0) * alpha_mult
            col = (c[0] / 255.0 * color_mult, c[1] / 255.0 * color_mult, c[2] / 255.0 * color_mult, a)
            sc = sample_part(d['scaleTrack'], t, [1.0, 1.0])
            sx = sc[0] * p['sx'] * self.scale
            sy = sc[1] * p['sy'] * self.scale

            pos = (m @ p['pos']) if self.bone_local else p['pos']
            vel = (rot @ p['vel']) if self.bone_local else p['vel']

            if self.draw_head:
                cell = int(sample_part_step(d['headCellTrack'], t) + p['cell']) % self.cells
                u0 = (cell % self.cols) / self.cols
                v0 = (cell // self.cols) / self.rows
                u1, v1 = u0 + 1.0 / self.cols, v0 + 1.0 / self.rows

                h = k = None
                if self.flags & F_VELOCITY_ORIENT:
                    q = vel - forward * vel.dot(forward)
                    if q.length > 1e-5:
                        q.normalize()
                        h = q * sx
                        k = forward.cross(q) * sy
                if h is None:
                    ang = p['spin0'] + p['spin'] * p['age']
                    ca, sa = math.cos(ang), math.sin(ang)
                    h = (ax * ca + bx * sa) * sx
                    k = (bx * ca - ax * sa) * sy

                verts += [pos - h - k, pos + h - k, pos + h + k, pos - h + k]
                # image rows run top to bottom in the source; Blender's V runs upwards
                uvs += [(u0, 1.0 - v1), (u1, 1.0 - v1), (u1, 1.0 - v0), (u0, 1.0 - v0)]
                colors += [col] * 4

            if self.draw_tail:
                cell = int(sample_part_step(d['tailCellTrack'], t) + p['cell']) % self.cells
                u0 = (cell % self.cols) / self.cols
                v0 = (cell // self.cols) / self.rows
                u1, v1 = u0 + 1.0 / self.cols, v0 + 1.0 / self.rows
                fall = math.exp(-d['drag'] * p['age']) if d['drag'] != 0 else 1.0
                reach = (min(p['age'], d['tailLength']) if (self.flags & F_CLAMP_TAIL) else d['tailLength']) * fall
                tail = -vel * reach
                w = tail.cross(forward)
                if w.length > 1e-6:
                    w = w.normalized() * sx
                    verts += [pos - w, pos + w, pos + tail + w, pos + tail - w]
                    uvs += [(u0, 1.0 - v0), (u1, 1.0 - v0), (u1, 1.0 - v1), (u0, 1.0 - v1)]
                    colors += [col] * 4

        return verts, uvs, colors


class RibbonSim:
    def __init__(self, d):
        self.d = d
        self.index = d['index']
        self.rate = d['edgesPerSecond'] if d['edgesPerSecond'] > 0 else 30.0
        self.life = d['edgeLifetime'] if d['edgeLifetime'] > 0 else 0.5
        self.max_life = self.life
        self.capacity = max(4, min(1024, int(math.ceil(self.rate * self.life)) + 3))
        self.edges = []  # newest first: [centre, up, age, fall speed]
        self.acc = 0.0
        self.color = [1.0, 1.0, 1.0]
        self.alpha = 1.0
        self.above = 0.0
        self.below = 0.0
        self.slot = 0

    def reset(self):
        self.edges = []
        self.acc = 0.0

    def step(self, tick, seq, time_ms, clock, m):
        d = self.d
        tr = d['tracks']
        self.color = sample_track(tr['color'], seq, time_ms, clock, [1.0, 1.0, 1.0])
        self.alpha = sample_track(tr['alpha'], seq, time_ms, clock, 1.0)
        self.above = sample_track(tr['heightAbove'], seq, time_ms, clock, 0.0)
        self.below = sample_track(tr['heightBelow'], seq, time_ms, clock, 0.0)
        self.slot = sample_track(tr['texSlot'], seq, time_ms, clock, 0)

        visible = True
        if tr['visibility'] and tr['visibility']['timestamps']:
            visible = sample_track(tr['visibility'], seq, time_ms, clock, 1) != 0

        centre = m @ Vector(d['position'])
        up = m.to_3x3() @ Vector((0.0, 0.0, 1.0))
        up = up.normalized() if up.length > 0 else Vector((0.0, 0.0, 1.0))

        for e in self.edges:
            e[2] += TICK
            if d['gravity'] != 0:
                e[3] -= d['gravity'] * TICK
                e[0] = e[0] + Vector((0.0, 0.0, e[3] * TICK))

        while self.edges and self.edges[-1][2] > self.life:
            self.edges.pop()

        if not visible:
            self.acc = 0.0
            return

        if not self.edges:
            self.edges = [[centre.copy(), up.copy(), 0.0, 0.0], [centre.copy(), up.copy(), 0.0, 0.0]]
            self.acc = 0.0
            return

        self.edges[0] = [centre.copy(), up.copy(), 0.0, 0.0]
        self.acc += self.rate * TICK
        while self.acc >= 1.0:
            self.acc -= 1.0
            self.edges.insert(0, [centre.copy(), up.copy(), 0.0, 0.0])
            if len(self.edges) > self.capacity:
                self.edges.pop()

    def build(self, right, up, forward):
        n = len(self.edges)
        if n < 2:
            return [], [], []

        d = self.d
        cols, rows = max(1, d['textureCols']), max(1, d['textureRows'])
        slot = int(max(0, self.slot)) % (cols * rows)
        u_base = (slot % cols) / cols
        v0 = (slot // cols) / rows
        v1 = v0 + 1.0 / rows
        col = (self.color[0], self.color[1], self.color[2], self.alpha)

        def corner(i, top):
            e = self.edges[i]
            h = self.above if top else -self.below
            u = u_base + min(1.0, e[2] / self.life) / cols
            return e[0] + e[1] * h, (u, 1.0 - (v0 if top else v1))

        verts, uvs, colors = [], [], []
        for i in range(n - 1):
            for idx, top in ((i, False), (i + 1, False), (i + 1, True), (i, True)):
                p, uv = corner(idx, top)
                verts.append(p)
                uvs.append(uv)
            colors += [col] * 4

        return verts, uvs, colors
