# Скелет → привязка к модели: base.glb + rig.json → skin.glb + отчёт.
# Blender без окна, пустая сцена.
#
#   blender --background --factory-startup --python-expr <этот код> -- base rig dst report
#
# rig.json: joints — точки скелета в координатах glTF (Y вверх, как их видит
# страница), bones — [{name, parent, head, tail}], head/tail — имена точек.
# Привязка — «Автоматические веса» Blender (тепловые). Сетки генератора
# разрезаны по швам, и на них веса не находятся — тогда считаем на копии
# (см. ниже) и переносим. Вершины, что всё равно остались без кости, берёт
# ближайшая кость.

import heapq
import math
import re
import sys
import json
import bpy
import bmesh
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.geometry import intersect_point_line
from mathutils.interpolate import poly_3d_calc
from mathutils.kdtree import KDTree

base, rig_path, dst, report_path = sys.argv[sys.argv.index('--') + 1:][:4]
rig = json.load(open(rig_path, encoding='utf-8'))

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=base)
scene = bpy.context.scene
view = bpy.context.view_layer
meshes = [o for o in scene.objects if o.type == 'MESH']

bpy.ops.object.select_all(action='DESELECT')
for o in meshes:
    o.select_set(True)
view.objects.active = meshes[0]
bpy.ops.object.parent_clear(type='CLEAR_KEEP_TRANSFORM')
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
for o in list(scene.objects):
    if o.type != 'MESH':
        bpy.data.objects.remove(o, do_unlink=True)


def gl2bl(p):
    return Vector((p[0], -p[2], p[1]))


# ── арматура ────────────────────────────────────────────────────────────────
data = bpy.data.armatures.new('Armature')
arm = bpy.data.objects.new('Armature', data)
scene.collection.objects.link(arm)
bpy.ops.object.select_all(action='DESELECT')
arm.select_set(True)
view.objects.active = arm
bpy.ops.object.mode_set(mode='EDIT')
joints = rig['joints']
for b in rig['bones']:
    eb = data.edit_bones.new(b['name'])
    eb.head = gl2bl(joints[b['head']])
    eb.tail = gl2bl(joints[b['tail']])
    # Ось Z кости — вперёд (у ступней, что сами смотрят вперёд, — вверх):
    # у левой и правой стороны оси зеркальные, повороты читаются одинаково.
    d = (eb.tail - eb.head).normalized()
    eb.roll = 0
    eb.align_roll(Vector((0, 0, 1)) if abs(d.y) > 0.9 else Vector((0, -1, 0)))
for b in rig['bones']:
    if b.get('parent'):
        eb = data.edit_bones[b['name']]
        eb.parent = data.edit_bones[b['parent']]
        eb.use_connect = (eb.parent.tail - eb.head).length < 1e-5
bpy.ops.object.mode_set(mode='OBJECT')
bone_names = [b['name'] for b in rig['bones']]


def unweighted(o):
    idx = {g.index for g in o.vertex_groups if g.name in bone_names}
    return [v for v in o.data.vertices if sum(g.weight for g in v.groups if g.group in idx) < 1e-6]


def clear_skin(o):
    for md in list(o.modifiers):
        if md.type == 'ARMATURE':
            o.modifiers.remove(md)
    o.vertex_groups.clear()


def auto_weights(objs):
    bpy.ops.object.select_all(action='DESELECT')
    for o in objs:
        o.select_set(True)
    arm.select_set(True)
    view.objects.active = arm
    bpy.ops.object.parent_set(type='ARMATURE_AUTO')


total = sum(len(o.data.vertices) for o in meshes)
auto_weights(meshes)
missed = sum(len(unweighted(o)) for o in meshes)
method = 'auto'
voxel = None

# ── привязка через копию ───────────────────────────────────────────────────
# Модель генератора — не одна оболочка, а десятки кусков: куртка, рубашка,
# ремень, шлёвки, брюки, да ещё разрезанные по швам. Тепловые веса Blender
# считает каждый кусок сам по себе: соседние куски (ремень и брюки под ним)
# получают разные веса и при сгибе расходятся — дыры у пояса, оторванные
# шлёвки (замер на Kian 13.10: 7 900 пар соседних точек расходились больше
# чем на 1 см, до 11 см). Поэтому у такой модели веса считаются на одной
# сплошной оболочке всего тела (Remesh вокселями), переносятся на каждую
# деталь по ближайшей точке оболочки и сглаживаются между соседними
# деталями — после этого расхождений больше 1 см нет (худшее 4 мм).
# Цельная модель (один кусок) привязывается напрямую, как раньше.
def proxy_copy():
    parts = []
    for o in meshes:
        d = o.copy()
        d.data = o.data.copy()
        d.parent = None
        d.matrix_world = o.matrix_world.copy()
        scene.collection.objects.link(d)
        clear_skin(d)
        parts.append(d)
    bpy.ops.object.select_all(action='DESELECT')
    for d in parts:
        d.select_set(True)
    view.objects.active = parts[0]
    if len(parts) > 1:
        bpy.ops.object.join()
    return view.objects.active


def weld(o):
    bm = bmesh.new()
    bm.from_mesh(o.data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=max(max(o.dimensions) * 1e-5, 1e-6))
    bm.to_mesh(o.data)
    bm.free()


def pieces(o):
    bm = bmesh.new()
    bm.from_mesh(o.data)
    seen = set()
    n = 0
    for v in bm.verts:
        if v.index in seen:
            continue
        n += 1
        stack = [v]
        seen.add(v.index)
        while stack:
            for e in stack.pop().link_edges:
                for u in e.verts:
                    if u.index not in seen:
                        seen.add(u.index)
                        stack.append(u)
    bm.free()
    return n


def shell(o, div):
    md = o.modifiers.new('Shell', 'REMESH')
    md.mode = 'VOXEL'
    md.voxel_size = max(max(o.dimensions) / div, 0.002)
    md.adaptivity = 0
    with bpy.context.temp_override(object=o, active_object=o, selected_objects=[o]):
        bpy.ops.object.modifier_apply(modifier=md.name)


def transfer(src, mapping):
    for o in meshes:
        clear_skin(o)
        dt = o.modifiers.new('Weights', 'DATA_TRANSFER')
        dt.object = src
        dt.use_object_transform = True
        dt.use_vert_data = True
        dt.data_types_verts = {'VGROUP_WEIGHTS'}
        dt.vert_mapping = mapping
        dt.layers_vgroup_select_src = 'ALL'
        dt.layers_vgroup_select_dst = 'NAME'
        with bpy.context.temp_override(object=o, active_object=o, selected_objects=[o]):
            bpy.ops.object.datalayout_transfer(modifier=dt.name)
            bpy.ops.object.modifier_apply(modifier=dt.name)
        am = o.modifiers.new('Armature', 'ARMATURE')
        am.object = arm
        if o.parent != arm:
            mw = o.matrix_world.copy()
            o.parent = arm
            o.matrix_world = mw


# Веса соседних точек разных деталей — к общему среднему (радиус ~1,4 см на
# человека 1,7 м): слои одежды и пряжки двигаются вместе с тем, на чём лежат.
def smooth_across(radius, rounds=2):
    pts = [(o, v.index, o.matrix_world @ v.co) for o in meshes for v in o.data.vertices]
    kd = KDTree(len(pts))
    for i, (_, _, p) in enumerate(pts):
        kd.insert(p, i)
    kd.balance()

    def read(o, vi):
        groups = o.vertex_groups
        return {groups[g.group].name: g.weight for g in o.data.vertices[vi].groups if groups[g.group].name in bone_names}
    cur = [read(o, vi) for (o, vi, _) in pts]
    # Точка без весов (на оболочке там пусто) — веса ближайшей точки с весами,
    # а не ближайшей кости целиком: жёсткая кость рвала деталь на 20 см.
    have = [i for i, w in enumerate(cur) if w]
    if have and len(have) < len(cur):
        kw = KDTree(len(have))
        for n, i in enumerate(have):
            kw.insert(pts[i][2], n)
        kw.balance()
        for i, w in enumerate(cur):
            if not w:
                cur[i] = dict(cur[have[kw.find(pts[i][2])[1]]])
    for _ in range(rounds):
        nxt = []
        for i, (_, _, p) in enumerate(pts):
            acc = {}
            tot = 0.0
            for (_, j, d) in kd.find_range(p, radius):
                w = 1.0 - d / radius
                tot += w
                for k, x in cur[j].items():
                    acc[k] = acc.get(k, 0.0) + x * w
            nxt.append({k: x / tot for k, x in acc.items()} if tot else cur[i])
        cur = nxt
    for (o, vi, _), w in zip(pts, cur):
        for k in bone_names:
            g = o.vertex_groups.get(k) or o.vertex_groups.new(name=k)
            if w.get(k, 0.0) > 1e-4:
                g.add([vi], w[k], 'REPLACE')
            else:
                g.remove([vi])


probe = proxy_copy()
weld(probe)
parts = pieces(probe)
bpy.data.objects.remove(probe, do_unlink=True)

if parts > 1 or missed > total * 0.01:
    # Оболочка: подробная, пока тепловые веса на ней находятся (на слишком
    # подробной Blender решения не находит вовсе), иначе — грубее.
    for div in (100, 80, 64, 50, 40):
        proxy = proxy_copy()
        weld(proxy)
        shell(proxy, div)
        auto_weights([proxy])
        ok = len(unweighted(proxy)) <= len(proxy.data.vertices) * 0.01
        if ok:
            transfer(proxy, 'POLYINTERP_NEAREST')
            method, voxel = 'shell', div
        bpy.data.objects.remove(proxy, do_unlink=True)
        if ok:
            break
    if method == 'shell':
        smooth_across(max(max(o.dimensions) for o in meshes) / 120)
    else:
        # Оболочка не вышла — по-старому: склеенная копия, затем ближайшая кость.
        proxy = proxy_copy()
        weld(proxy)
        auto_weights([proxy])
        if len(unweighted(proxy)) < len(proxy.data.vertices) * 0.5:
            transfer(proxy, 'NEAREST')
            method = 'weld'
        bpy.data.objects.remove(proxy, do_unlink=True)
    missed = sum(len(unweighted(o)) for o in meshes)

# ── ничья вершина — ближайшей кости ────────────────────────────────────────
segs = [(b.name, arm.matrix_world @ b.head_local, arm.matrix_world @ b.tail_local) for b in data.bones]


def seg_dist(p, a, b):
    q, t = intersect_point_line(p, a, b)
    t = min(1.0, max(0.0, t))
    return (p - a.lerp(b, t)).length


# ── рука держит только руку ────────────────────────────────────────────────
# Веса считаются по близости в пространстве, и рука забирает то, что просто
# рядом висит: кончики волос у плеча, край жилетки у локтя. Рука вверх — они
# вытягиваются шипами (merc_1, 23.12: рёбра растягивались в 10 раз). У «Человека»
# поэтому вес рук и плеч чистим по самой сетке:
#   голова  — выше подбородка рук нет; от шеи до подбородка — нет у островков,
#             что не связаны с руками ниже шеи (прядь у щеки; воротник и плечи
#             куртки связаны — их не трогаем); отдельный кусок, который почти
#             целиком держит голова (длинные волосы), — тоже без рук;
#   тело    — вес руки остаётся, пока до неё недалеко по поверхности: до края
#             жилетки от рукава — через подмышку, хотя локоть в двух сантиметрах;
#   вещи    — отдельный кусок (сумка, ножны, ремень), который предплечье и кисть
#             держат меньше чем наполовину, их не слушается вовсе.
# Освободившийся вес — остальным костям вершины; не осталось — от соседей по
# сетке: у пряди соседи — голова, у высокого воротника — грудь и шея.
ARM = re.compile(r'^(Left|Right)(Shoulder|UpperArm|LowerArm|Hand|Fingers|Thumb)$')
LIMB = re.compile(r'^(Left|Right)(UpperArm|LowerArm|Hand|Fingers|Thumb)$')
CLAV = re.compile(r'^(Left|Right)Shoulder$')
FORE = re.compile(r'^(Left|Right)(LowerArm|Hand|Fingers|Thumb)$')


HUMAN = {'Head', 'Neck', 'LeftUpperArm', 'RightUpperArm'} <= set(bone_names)
head_of = {b['name']: gl2bl(joints[b['head']]) for b in rig['bones']}
size = max(max(o.dimensions) for o in meshes)

# Вся модель одной сеткой: точки на шве — одна вершина. at — место, w — веса
# {кость: доля}, links — соседи по рёбрам с длиной, refs — вершины файла.
at, w, links, refs, tris = [], [], [], [], []


def read_mesh():
    ids = {}
    for o in meshes:
        names = {g.index: g.name for g in o.vertex_groups if g.name in bone_names}
        mine = []
        for v in o.data.vertices:
            p = o.matrix_world @ v.co
            k = tuple(round(c / size * 20000) for c in p)
            if k not in ids:
                ids[k] = len(at)
                at.append(p)
                w.append({names[g.group]: g.weight for g in v.groups if g.group in names and g.weight > 1e-4})
                links.append({})
                refs.append([])
            mine.append(ids[k])
            refs[ids[k]].append((o, v.index))
        for e in o.data.edges:
            a, b = mine[e.vertices[0]], mine[e.vertices[1]]
            if a != b:
                links[a][b] = links[b][a] = (at[a] - at[b]).length
        o.data.calc_loop_triangles()
        for t in o.data.loop_triangles:
            q = tuple(mine[i] for i in t.vertices)
            if len(set(q)) == 3:
                tris.append(q)


def write_mesh(items):
    for i in items:
        for o, vi in refs[i]:
            for n in bone_names:
                g = o.vertex_groups.get(n) or o.vertex_groups.new(name=n)
                if w[i].get(n, 0.0) > 1e-4:
                    g.add([vi], w[i][n], 'REPLACE')
                else:
                    g.remove([vi])


# Переход между точками, что держатся за разные кости, размазать по сетке.
def soften(zone, rounds=6):
    for _ in range(rounds):
        nxt = {}
        for i in zone:
            acc = {n: x * 0.5 for n, x in w[i].items()}
            pull = {j: 1.0 / max(d, 1e-3 * size) for j, d in links[i].items()}
            tot = sum(pull.values()) or 1.0
            for j, k in pull.items():
                for n, x in w[j].items():
                    acc[n] = acc.get(n, 0.0) + 0.5 * x * k / tot
            full = sum(acc.values()) or 1.0
            nxt[i] = {n: x / full for n, x in acc.items()}
        for i, q in nxt.items():
            w[i] = q


def calm_arms():
    chin, neck = head_of['Head'].z, head_of['Neck'].z

    def flood(start, ok):
        seen = {start}
        todo = [start]
        while todo:
            for j in links[todo.pop()]:
                if j not in seen and ok(j):
                    seen.add(j)
                    todo.append(j)
        return seen

    def share(i, what):
        return sum(x for n, x in w[i].items() if what.match(n))

    touched = set()

    # Убрать у вершин вес костей what (весь или долю) и раздать его остальным.
    def drop(items, what):
        empty = set()
        for i, keep in items.items():
            q = {n: x * keep if what.match(n) else x for n, x in w[i].items()}
            q = {n: x for n, x in q.items() if x > 1e-4}
            tot = sum(q.values())
            if sum(x for n, x in q.items() if not what.match(n)) < 0.1 and keep < 0.5:
                empty.add(i)
                w[i] = {}
            else:
                w[i] = {n: x / tot for n, x in q.items()}
            touched.add(i)
        while empty:                                   # волной от края островка внутрь
            wave = {}
            for i in empty:
                acc = {}
                for j in links[i]:
                    if j not in empty:
                        for n, x in w[j].items():
                            if not what.match(n):
                                acc[n] = acc.get(n, 0) + x
                tot = sum(acc.values())
                if tot > 1e-4:
                    wave[i] = {n: x / tot for n, x in acc.items()}
            if not wave:                               # соседей нет — ближайшей кости не из рук
                for i in empty:
                    near = min((b for b in segs if not what.match(b[0])), key=lambda b: seg_dist(at[i], b[1], b[2]))
                    w[i] = {near[0]: 1.0}
                break
            for i, q in wave.items():
                w[i] = q
            empty -= set(wave)

    parts, seen = [], set()
    for i in range(len(at)):
        if i not in seen:
            part = flood(i, lambda j: True)
            seen |= part
            parts.append(part)

    # Голова.
    arm = [share(i, ARM) for i in range(len(at))]
    bad = {i for i, p in enumerate(at) if p.z > chin and arm[i] > 1e-3}
    seen = set()
    for i, p in enumerate(at):
        if i in seen or i in bad or p.z <= neck or arm[i] < 0.05:
            continue
        isle = flood(i, lambda j: arm[j] >= 0.05 and at[j].z <= chin)
        seen |= isle
        if all(at[j].z > neck for j in isle) and any(w[k].get('Head', 0) > 0.5 for j in isle for k in links[j]):
            bad |= isle
    for part in parts:
        if sum(w[j].get('Head', 0) for j in part) > 0.7 * len(part):
            bad |= {j for j in part if arm[j] > 1e-3}
    drop({i: 0.0 for i in bad}, ARM)

    # Вещи.
    for part in parts:
        fore = {j: share(j, FORE) for j in part}
        if sum(fore.values()) < 0.5 * len(part) and max(fore.values()) < 0.95:
            drop({j: 0.0 for j, x in fore.items() if x > 1e-3}, FORE)

    # Тело: путь по поверхности от точек, что точно на руке (плечевая кость
    # считается отдельно — она по праву держит верх груди). До near роста вес
    # остаётся, к far сходит на нет; путь почти прямой — это и есть рука.
    def fade(core, what, near=0.05, far=0.12):
        if not core:
            return
        way = {i: 0.0 for i in core}
        heap = [(0.0, i) for i in core]
        while heap:
            d, i = heapq.heappop(heap)
            if d > way[i]:
                continue
            for j, step in links[i].items():
                if d + step < way.get(j, 1e9):
                    way[j] = d + step
                    heapq.heappush(heap, (d + step, j))
        kd = KDTree(len(core))
        for n, i in enumerate(core):
            kd.insert(at[i], n)
        kd.balance()
        out = {}
        for i, d in way.items():
            if d <= near * size or share(i, what) < 1e-3 or d < 1.5 * kd.find(at[i])[2]:
                continue
            out[i] = max(0.0, 1.0 - (d / size - near) / (far - near))
        drop(out, what)

    limb = [i for i in range(len(at)) if share(i, LIMB) > 0.9]
    fade(limb, LIMB)
    fade(limb + [i for i in range(len(at)) if share(i, CLAV) > 0.6], CLAV)

    # После чистки соседние точки могут держаться за разные кости — переход
    # размазываем по сетке: у поправленных точек и ещё двух колец вокруг.
    # Сами руки и голову не размываем.
    zone = {i for i in touched if share(i, LIMB) <= 0.9 and at[i].z <= chin}
    for _ in range(2):
        zone |= {j for i in zone for j in links[i] if share(j, LIMB) <= 0.9 and at[j].z <= chin}
    soften(zone)
    return touched | zone


# ── одежда и вещи: что на чём лежит ────────────────────────────────────────
# Веса по близости делят между костями и то, что ездит целиком: нож в ножнах
# гнулся между бедром и тазом, навершие отъезжало от рукояти, пояс ходил за
# ногами, а между рукавом и проймой жилета у поднятой руки открывалась дыра
# (merc_1_apose, 24.12). Три правила, только для «Человека»:
#   пояс  — выше тазобедренного сустава доля бедра плавно отходит тазу;
#   слои  — ткань, лежащая на другой ткани, берёт веса той, на которой лежит;
#   вещи  — отдельная деталь, что не охватывает ни одной кости (нож, сумка,
#           пряжка), едет целиком: один набор весов — от места, где она висит;
#           вещи, что касаются друг друга, — одной группой.
THIGH = re.compile(r'^(Left|Right)UpperLeg$')
WAIST = 0.05         # доля роста: на столько выше сустава бедро сходит на нет
LAYER = 0.012        # слой лежит на слое: не дальше этой доли роста
SEAM = 0.004         # края слоёв сходятся: рукав в пройме
TOUCH = 0.0025       # вещи касаются друг друга
THIN = 0.2           # шире этого в двух измерениях — плащ, а не вещь


def mix(items):
    acc, tot = {}, 0.0
    for q, k in items:
        tot += k
        for n, x in q.items():
            acc[n] = acc.get(n, 0.0) + x * k
    return {n: x / tot for n, x in acc.items()} if tot else {}


def dress():
    changed = set()
    # Пояс.
    for i, p in enumerate(at):
        for n in [n for n in w[i] if THIGH.match(n)]:
            k = (p.z - head_of[n].z) / (WAIST * size)
            if k <= 0:
                continue
            k = min(1.0, k)
            off = w[i][n] * k * k * (3 - 2 * k)
            w[i][n] -= off
            w[i]['Hips'] = w[i].get('Hips', 0.0) + off
            changed.add(i)

    # Детали: связные куски сетки.
    part_of = [-1] * len(at)
    parts = []
    for i in range(len(at)):
        if part_of[i] >= 0:
            continue
        todo, items = [i], []
        part_of[i] = len(parts)
        while todo:
            j = todo.pop()
            items.append(j)
            for u in links[j]:
                if part_of[u] < 0:
                    part_of[u] = len(parts)
                    todo.append(u)
        parts.append(items)
    faces = [[] for _ in parts]
    for t in tris:
        faces[part_of[t[0]]].append(t)

    # Охватывает ли деталь кость: видна ли она вокруг неё почти со всех сторон.
    def around(k):
        pts = []
        for a, b, c in faces[k]:
            for u, v in ((a, b), (b, c), (c, a)):
                n = max(1, int((at[u] - at[v]).length / (0.01 * size)))
                pts += [at[u].lerp(at[v], x / n) for x in range(n)]
        for _, a, b in segs:
            d = b - a
            L = d.length
            if L < 1e-6:
                continue
            d = d / L
            u = d.orthogonal().normalized()
            v = d.cross(u)
            seen = set()
            for p in pts:
                q = p - a
                if -0.25 * L <= q.dot(d) <= 1.25 * L:
                    seen.add(int((math.atan2(q.dot(v), q.dot(u)) / math.pi + 1) * 8) % 16)
            if len(seen) >= 13:
                return True
        return False

    def breadth(k):
        """Второй по величине размер детали — по её собственным осям."""
        pts = np.array([at[i] for i in parts[k]])
        _, _, ax = np.linalg.svd(pts - pts.mean(axis=0), full_matrices=False)
        return sorted(np.ptp(pts @ ax.T, axis=0))[1]

    whole = [k for k in range(len(parts)) if faces[k] and len(parts) > 1 and breadth(k) < THIN * size and not around(k)]
    soft = [t for k in range(len(parts)) if k not in whole for t in faces[k]]
    if not soft:
        whole, soft = [], tris

    # Слои.
    norm = [Vector((0, 0, 0)) for _ in at]
    for a, b, c in tris:
        n = (at[b] - at[a]).cross(at[c] - at[a])
        for i in (a, b, c):
            norm[i] += n
    for n in norm:
        n.normalize()
    tree = BVHTree.FromPolygons(at, soft)

    def share_at(tri, p):
        a, b, c = tri
        k = poly_3d_calc([at[a], at[b], at[c]], p)
        return mix([(w[a], k[0]), (w[b], k[1]), (w[c], k[2])])

    def reach(i):
        """Докуда от точки по самой сетке — недалеко, дальше уже другой слой."""
        seen, q = {i: 0.0}, [(0.0, i)]
        while q:
            d, j = heapq.heappop(q)
            if d > seen[j]:
                continue
            for u, e in links[j].items():
                if d + e < 0.04 * size and d + e < seen.get(u, 1e9):
                    seen[u] = d + e
                    heapq.heappush(q, (d + e, u))
        return seen

    def apart(seen, tri, hit, dist):
        way = min(seen.get(j, 1e9) + (at[j] - hit).length for j in tri)
        return way > max(0.01 * size, 4 * dist)

    def under(i):
        """Треугольник ткани, на которой лежит точка, и место на нём."""
        seen, start = reach(i), at[i]
        d = -norm[i]
        p, left = at[i] + d * (1e-5 * size), LAYER * size
        for _ in range(6):
            hit, n, f, dist = tree.ray_cast(p, d, left)
            if hit is None:
                return None
            if n.dot(norm[i]) > 0.3 and i not in soft[f] and apart(seen, soft[f], hit, (hit - start).length):
                return soft[f], hit
            p = hit + d * (1e-5 * size)
            left -= dist + 1e-5 * size
            if left <= 0:
                return None
        return None

    loose = {i for k in whole for i in parts[k]}
    lies = {}
    for i in range(len(at)):
        if i in loose or w[i].get('Head', 0) > 0.3:
            continue
        hit = under(i)
        if hit and max(w[j].get('Head', 0) for j in hit[0]) < 0.3:
            lies[i] = hit
    for _ in range(3):                                 # ремень на жилете, жилет на рубашке
        fresh = {i: share_at(*hit) for i, hit in lies.items()}
        for i, q in fresh.items():
            w[i] = q
    # Края: рукав входит в пройму, точки рядом, а сеткой не связаны (или связаны
    # далеко). Держать их вместе — общий вес пополам с обеих сторон.
    meet = {}
    for i in range(len(at)):
        if i in loose or i in lies or w[i].get('Head', 0) > 0.3:
            continue
        seen, best = reach(i), None
        for hit, n, f, dist in tree.find_nearest_range(at[i], SEAM * size):
            if n.dot(norm[i]) > 0.3 and i not in soft[f] and (best is None or dist < best[2]) and apart(seen, soft[f], hit, dist):
                best = (soft[f], hit, dist)
        if best and max(w[j].get('Head', 0) for j in best[0]) < 0.3:
            meet[i] = best[:2]
    for _ in range(4):
        fresh = {i: mix([(w[i], 1.0), (share_at(*hit), 1.0)]) for i, hit in meet.items()}
        for i, q in fresh.items():
            w[i] = q
    lies.update(meet)
    changed |= set(lies)
    ring = set(lies)
    for _ in range(2):
        ring |= {j for i in ring for j in links[i] if w[j].get('Head', 0) < 0.3 and j not in loose}
    ring -= set(lies)
    soften(ring)
    changed |= ring

    # Вещи: группами, вес — от того, чего вещь касается.
    group = {k: k for k in whole}

    def top(k):
        while group[k] != k:
            k = group[k]
        return k
    trees = {k: BVHTree.FromPolygons(at, faces[k]) for k in whole}
    for a in whole:
        for b in whole:
            if a != b and top(a) != top(b) and any(trees[b].find_nearest(at[i], TOUCH * size)[0] is not None for i in parts[a]):
                group[top(a)] = top(b)
    held = {}
    for g in {top(k) for k in whole}:
        mine = [i for k in whole if top(k) == g for i in parts[k]]
        z0, z1 = min(at[i].z for i in mine), max(at[i].z for i in mine)
        def touch(low):
            near = []
            for i in mine:
                if at[i].z < low:
                    continue
                hit, _, f, dist = tree.find_nearest(at[i])
                if hit is not None:
                    near.append((dist, soft[f], hit))
            near.sort(key=lambda x: x[0])
            near = [x for x in near if x[0] <= near[0][0] + 0.005 * size]
            return mix([(share_at(t, p), 1.0) for _, t, p in near])

        # Пришито — по всему касанию; висит с пояса вдоль бедра — по верху.
        q = touch(z0)
        if any(THIGH.match(n) and x > 0.05 for n, x in q.items()) and z1 > min(head_of[n].z for n in head_of if THIGH.match(n)):
            q = touch(z1 - 0.35 * (z1 - z0))
        q = {n: x for n, x in q.items() if x >= 0.1} or q
        q = dict(sorted(q.items(), key=lambda x: -x[1])[:4])
        tot = sum(q.values())
        held[g] = {n: x / tot for n, x in q.items()}
        for i in mine:
            w[i] = dict(held[g])
        changed |= set(mine)

    # Отчёт: какая деталь кому отдана (координаты glTF, метры).
    out = []
    for k in sorted(range(len(parts)), key=lambda k: -len(parts[k])):
        pts = [at[i] for i in parts[k]]
        lo = [min(p[c] for p in pts) for c in range(3)]
        hi = [max(p[c] for p in pts) for c in range(3)]
        q = held[top(k)] if k in group else mix([(w[i], 1.0) for i in parts[k]])
        out.append({
            'object': refs[parts[k][0]][0][0].name, 'verts': len(parts[k]), 'whole': k in group,
            **({'group': 1 + sorted(held).index(top(k))} if k in group else {}),
            'center': [round((lo[0] + hi[0]) / 2, 3), round((lo[2] + hi[2]) / 2, 3), round(-(lo[1] + hi[1]) / 2, 3)],
            'size': [round(hi[0] - lo[0], 3), round(hi[2] - lo[2], 3), round(hi[1] - lo[1], 3)],
            'held_by': {n: round(x, 2) for n, x in sorted(q.items(), key=lambda x: -x[1]) if x >= 0.05},
        })
    return changed, out, len(lies)


calmed, layered, details = 0, 0, []
if HUMAN:
    read_mesh()
    fix = calm_arms()
    calmed = len(fix)
    more, details, layered = dress()
    write_mesh(fix | more)

fixed = 0
for o in meshes:
    for n in bone_names:
        if n not in o.vertex_groups:
            o.vertex_groups.new(name=n)
    for v in unweighted(o):
        p = o.matrix_world @ v.co
        name = min(segs, key=lambda s: seg_dist(p, s[1], s[2]))[0]
        o.vertex_groups[name].add([v.index], 1.0, 'REPLACE')
        fixed += 1
    # Не больше 4 костей на вершину и сумма 1 — так ждут Godot и Unity.
    with bpy.context.temp_override(object=o, active_object=o, selected_objects=[o]):
        bpy.ops.object.vertex_group_limit_total(group_select_mode='ALL', limit=4)
        bpy.ops.object.vertex_group_normalize_all(group_select_mode='ALL', lock_active=False)

bpy.ops.object.select_all(action='DESELECT')
arm.select_set(True)
for o in meshes:
    o.select_set(True)
view.objects.active = arm
bpy.ops.export_scene.gltf(filepath=dst, export_format='GLB', export_yup=True,
                          export_skins=True, export_animations=False)

json.dump({'method': method, 'voxel': voxel, 'parts': parts, 'verts': total, 'missed': missed, 'fixed': fixed, 'calmed': calmed, 'layered': layered, 'v': 3,
           'bones': len(bone_names), 'details': details}, open(report_path, 'w', encoding='utf-8'), ensure_ascii=False)
