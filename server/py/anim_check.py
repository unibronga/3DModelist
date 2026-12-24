# Проверка стыков в движении — вторые глаза агента-аниматора: те же кадры, что
# на листе позы, но изнанка граней ярко-пурпурная, со всех сторон и крупно там,
# где рвётся одежда: подмышки, шея, пояс, пах. Два листа (строки — кадры) и
# замер: сколько изнанки видно в клетке — и сколько её было там же в покое.
#
#   blender --background --factory-startup --python-expr <код> -- anim.glb all.png close.png report.json frames fps
#
# Workbench изнанку цветом не красит, поэтому рядом с моделью стоит её копия,
# вывернутая наизнанку, из пурпурного материала; задние грани обеих не рисуются.

import sys
import json
import math
import bpy
import numpy as np
from mathutils import Vector

src, out_all, out_close, report, frames, fps = sys.argv[sys.argv.index('--') + 1:][:6]
frames = [int(x) for x in frames.split(',') if x.strip()]
bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene
sc.render.fps = int(fps)
sc.render.fps_base = 1.0
bpy.ops.import_scene.gltf(filepath=src)
arm = next((o for o in sc.objects if o.type == 'ARMATURE'), None)
if not arm:
    raise SystemExit('нет скелета')
shapes = {pb.custom_shape for pb in arm.pose.bones if pb.custom_shape}
for o in shapes:
    o.hide_render = True
meshes = [o for o in sc.objects if o.type == 'MESH' and o not in shapes]
if arm.animation_data and not arm.animation_data.action and bpy.data.actions:
    arm.animation_data.action = bpy.data.actions[0]

pink = bpy.data.materials.new('inside')
pink.diffuse_color = (1, 0, 1, 1)
for o in meshes:
    c = o.copy()
    c.data = o.data.copy()
    c.data.flip_normals()
    c.data.materials.clear()
    c.data.materials.append(pink)
    sc.collection.objects.link(c)

sc.render.engine = 'BLENDER_WORKBENCH'
sh = sc.display.shading
sh.light = 'STUDIO'
sh.show_specular_highlight = False      # блик выбелил бы пурпурное
sh.color_type = 'TEXTURE'
sh.show_backface_culling = True
sh.show_object_outline = False
sh.show_cavity = True            # грани всё равно читаются
sc.display.render_aa = '5'
sc.view_settings.view_transform = 'Standard'
sc.render.film_transparent = False
sc.world = bpy.data.worlds.new('w')
sc.world.color = (0.12, 0.13, 0.15)
S = 260
sc.render.resolution_x = S
sc.render.resolution_y = S
cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam'))
sc.collection.objects.link(cam)
sc.camera = cam
cam.data.type = 'ORTHO'


def points():
    dg = bpy.context.evaluated_depsgraph_get()
    out = []
    for o in meshes:
        e = o.evaluated_get(dg)
        m = e.to_mesh()
        co = np.empty(len(m.vertices) * 3)
        m.vertices.foreach_get('co', co)
        mw = np.array(e.matrix_world)
        out.append(co.reshape(-1, 3) @ mw[:3, :3].T + mw[:3, 3])
        e.to_mesh_clear()
    return np.concatenate(out)


arm.data.pose_position = 'REST'
bpy.context.view_layer.update()
rest = points()
H = float(np.ptp(rest[:, 2]))

# Blender: лицо — на −Y, левая сторона персонажа — +X.
F, L, U = Vector((0, -1, 0)), Vector((1, 0, 0)), Vector((0, 0, 1))
sides = [('front', F), ('left', L), ('back', -F), ('right', -L), ('top', U + F * 0.02), ('bottom', -U + F * 0.02)]
# Места крупно: кость, сдвиг от её начала (доли роста), откуда смотреть, размер.
places = [
    ('left_armpit', 'LeftUpperArm', (0, 0, -0.02), F * 0.8 + L * 0.55 - U * 0.45, 0.2),
    ('right_armpit', 'RightUpperArm', (0, 0, -0.02), F * 0.8 - L * 0.55 - U * 0.45, 0.2),
    ('neck', 'Neck', (0, 0, 0.01), F + U * 0.25, 0.2),
    ('belt_front', 'Hips', (0, 0, 0.03), F + U * 0.1, 0.32),
    ('belt_back', 'Hips', (0, 0, 0.03), -F + U * 0.1, 0.32),
    ('groin', 'Hips', (0, 0, -0.05), F * 0.8 - U * 0.6, 0.26),
]
places = [p for p in places if p[1] in arm.pose.bones]


def shoot(aim, d, width):
    d = d.normalized()
    cam.location = aim + d * H * 3
    cam.rotation_euler = (-d).to_track_quat('-Z', 'Y').to_euler()
    cam.data.ortho_scale = width
    sc.render.filepath = out_all + '.tile.png'
    bpy.ops.render.render(write_still=True)
    img = bpy.data.images.load(sc.render.filepath)
    a = np.empty(S * S * 4, dtype=np.float32)
    img.pixels.foreach_get(a)
    bpy.data.images.remove(img)
    a = a.reshape(S, S, 4)
    # Пурпурное в тени темнее, но красного и синего в нём поровну, а зелёного нет.
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    share = float(((r > 0.25) & (g < r * 0.3) & (np.abs(r - b) < r * 0.15)).mean()) * 100
    return a, share


def look():
    """Все клетки позы, что стоит сейчас."""
    bpy.context.view_layer.update()
    p = points()
    lo, hi = Vector(p.min(axis=0)), Vector(p.max(axis=0))
    one = [shoot((lo + hi) / 2, d, max(hi - lo) * 1.06) for _, d in sides]
    two = []
    for _, bone, off, d, width in places:
        two.append(shoot(arm.matrix_world @ arm.pose.bones[bone].head + Vector(off) * H, d, width * H))
    return one, two


r1, r2 = look()
arm.data.pose_position = 'POSE'
rows1, rows2, found = [], [], []
for f in frames:
    sc.frame_set(f)
    one, two = look()
    rows1.append(np.concatenate([a for a, _ in one], axis=1))
    if two:
        rows2.append(np.concatenate([a for a, _ in two], axis=1))
    for names, now, was in ((sides, one, r1), (places, two, r2)):
        for n, (_, x), (_, y) in zip(names, now, was):
            found.append({'frame': f, 'place': n[0], 'inside': round(x, 2), 'at_rest': round(y, 2)})


def save(rows, dst):
    sheet = np.concatenate(rows[::-1], axis=0)      # пиксели идут снизу вверх
    h, w = sheet.shape[:2]
    for k in range(1, w // S):
        sheet[:, k * S - 1:k * S + 1, :3] = 0.35
    for k in range(1, h // S):
        sheet[k * S - 1:k * S + 1, :, :3] = 0.35
    im = bpy.data.images.new('sheet', w, h)
    im.pixels.foreach_set(sheet.ravel())
    im.filepath_raw = dst
    im.file_format = 'PNG'
    im.save()


save(rows1, out_all)
if rows2:
    save(rows2, out_close)
json.dump({'sides': [n for n, _ in sides], 'places': [p[0] for p in places], 'cells': found}, open(report, 'w'))
