// Движение без страницы: поза в любой кадр, GLB с движением для Blender и
// замеры позы — чтобы агент проверял своё движение, а не ставил ключи вслепую.
//
// Источник — привязанная модель anim/<модель>/skin.glb (узлы костей с позой
// покоя) и движение студии (clips/<id>.json). Законы перехода между ключами —
// те же, что у страницы (src/anim-clip.js): плавно, ровно, скачком, по кругу.

import fs from 'node:fs';

// ── кватернионы [x, y, z, w] и матрицы 4×4 (по столбцам, как в glTF) ────────
export const qnorm = (q) => { const l = Math.hypot(...q) || 1; return q.map((v) => v / l); };
function slerp(a, b, t) {
  let [bx, by, bz, bw] = b;
  let cos = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (cos < 0) { cos = -cos; bx = -bx; by = -by; bz = -bz; bw = -bw; }
  if (cos > 0.9995) return qnorm([a[0] + (bx - a[0]) * t, a[1] + (by - a[1]) * t, a[2] + (bz - a[2]) * t, a[3] + (bw - a[3]) * t]);
  const th = Math.acos(cos), s = Math.sin(th);
  const ka = Math.sin((1 - t) * th) / s, kb = Math.sin(t * th) / s;
  return [a[0] * ka + bx * kb, a[1] * ka + by * kb, a[2] * ka + bz * kb, a[3] * ka + bw * kb];
}
function compose(t = [0, 0, 0], q = [0, 0, 0, 1], s = [1, 1, 1]) {
  const [x, y, z, w] = q;
  return [
    (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
    2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
    2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}
function mmul(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
const apply = (m, p) => [0, 1, 2].map((r) => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
function invRigid(m) {   // обратная к повороту со сдвигом (масштаб костей — 1): [Rᵀ | −Rᵀt]
  const t = [m[12], m[13], m[14]];
  const col = (c) => [m[c * 4], m[c * 4 + 1], m[c * 4 + 2]];     // столбец R = строка Rᵀ
  const [c0, c1, c2] = [col(0), col(1), col(2)];
  const d = (a) => a[0] * t[0] + a[1] * t[1] + a[2] * t[2];
  return [c0[0], c1[0], c2[0], 0, c0[1], c1[1], c2[1], 0, c0[2], c1[2], c2[2], 0, -d(c0), -d(c1), -d(c2), 1];
}

// ── GLB ─────────────────────────────────────────────────────────────────────
export function readGlb(file) {
  const buf = fs.readFileSync(file);
  const len = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + len).toString('utf8'));
  const bin = buf.subarray(20 + len + 8, 20 + len + 8 + buf.readUInt32LE(20 + len));
  return { json, bin };
}
export function writeGlb(file, json, bin) {
  let text = Buffer.from(JSON.stringify(json), 'utf8');
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const b = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4, 0)]);
  const head = Buffer.alloc(12);
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + text.length + 8 + b.length, 8);
  const c1 = Buffer.alloc(8); c1.writeUInt32LE(text.length, 0); c1.writeUInt32LE(0x4e4f534a, 4);
  const c2 = Buffer.alloc(8); c2.writeUInt32LE(b.length, 0); c2.writeUInt32LE(0x004e4942, 4);
  fs.writeFileSync(file, Buffer.concat([head, c1, text, c2, b]));
}

// Blender пишет костям масштаб 0.9999999 — округление, а не масштаб. Движку
// он ни к чему: у узлов костей остаются только место и поворот.
export function tidySkin(file) {
  const { json, bin } = readGlb(file);
  let n = 0;
  for (const x of json.nodes || []) if (x.scale && x.scale.every((v) => Math.abs(v - 1) < 1e-3)) { delete x.scale; n++; }
  if (n) writeGlb(file, json, Buffer.from(bin));
}

// ── поза в кадр — как sample() у страницы ───────────────────────────────────
const ease = (e, k) => (e === 'step' ? 0 : e === 'linear' ? k : k * k * (3 - 2 * k));
export function sample(clip, bone, f) {
  const ks = clip.keys[bone];
  if (!ks?.length) return null;
  const n = clip.frames;
  let a, b, fa, fb;
  const i = ks.findIndex((k) => k.f > f);
  if (i === -1) {
    a = ks[ks.length - 1]; fa = a.f;
    if (!clip.loop) return { q: a.q, p: a.p || null };
    b = ks[0]; fb = b.f + n;
  } else if (i === 0) {
    b = ks[0]; fb = b.f;
    if (!clip.loop) return { q: b.q, p: b.p || null };
    a = ks[ks.length - 1]; fa = a.f - n;
  } else { a = ks[i - 1]; b = ks[i]; fa = a.f; fb = b.f; }
  if (a === b || fb <= fa) return { q: a.q, p: a.p || null };
  const k = ease(a.e || 'smooth', (f - fa) / (fb - fa));
  const p = a.p && b.p ? a.p.map((v, j) => v + (b.p[j] - v) * k) : a.p || b.p || null;
  return { q: slerp(qnorm(a.q), qnorm(b.q), k), p };
}

// Скелет привязанной модели: узлы, родители, поза покоя.
export function skeleton(skinFile) {
  const { json, bin } = readGlb(skinFile);
  const parent = new Map();
  json.nodes.forEach((n, i) => (n.children || []).forEach((c) => parent.set(c, i)));
  const joints = new Set(json.skins?.[0]?.joints || []);
  const byName = new Map(json.nodes.map((n, i) => [n.name, i]));
  return { json, bin, parent, joints, byName };
}

// Мировые матрицы всех узлов в кадр f (без движения — поза покоя).
export function worlds(sk, clip = null, f = 0) {
  const W = new Map();
  const local = (i) => {
    const n = sk.json.nodes[i];
    if (n.matrix) return n.matrix;
    const s = clip && sk.joints.has(i) ? sample(clip, n.name, f) : null;
    return compose(s?.p || n.translation, s?.q || n.rotation, n.scale);
  };
  const get = (i) => {
    if (W.has(i)) return W.get(i);
    const m = sk.parent.has(i) ? mmul(get(sk.parent.get(i)), local(i)) : local(i);
    W.set(i, m);
    return m;
  };
  sk.json.nodes.forEach((_, i) => get(i));
  return W;
}

// ── сетка в позе: вершины привязанной модели в любой кадр ───────────────────
const COMP = { 5120: [Int8Array, 1], 5121: [Uint8Array, 1], 5122: [Int16Array, 2], 5123: [Uint16Array, 2], 5125: [Uint32Array, 4], 5126: [Float32Array, 4] };
const WIDTH = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
export function readAcc(json, bin, i) {
  const a = json.accessors[i];
  const v = json.bufferViews[a.bufferView];
  const [T, size] = COMP[a.componentType];
  const w = WIDTH[a.type];
  const step = v.byteStride || size * w;
  const out = new Float64Array(a.count * w);
  const base = bin.byteOffset + (v.byteOffset || 0) + (a.byteOffset || 0);
  const dv = new DataView(bin.buffer);
  const get = { 5120: 'getInt8', 5121: 'getUint8', 5122: 'getInt16', 5123: 'getUint16', 5125: 'getUint32', 5126: 'getFloat32' }[a.componentType];
  for (let k = 0; k < a.count; k++) for (let c = 0; c < w; c++) out[k * w + c] = dv[get](base + k * step + c * size, true);
  if (a.normalized && T !== Float32Array) { const m = 2 ** (8 * size - (T.name.startsWith('U') ? 0 : 1)) - 1; for (let k = 0; k < out.length; k++) out[k] = Math.max(-1, out[k] / m); }
  return out;
}

/**
 * Сетка привязанной модели: вершины всех деталей подряд, кости и веса,
 * рёбра и номера «одинаковых» точек (сетка разрезана по швам — точки на шве
 * лежат в одном месте, но это разные вершины).
 */
export function skinMesh(skinFile) {
  const sk = skeleton(skinFile);
  const { json, bin } = sk;
  const skin = json.skins?.[0];
  if (!skin) return null;
  const ibm = readAcc(json, bin, skin.inverseBindMatrices);
  const pos = [], jnt = [], wgt = [], tris = [];
  for (const n of json.nodes) {
    if (n.mesh == null || n.skin == null) continue;
    for (const p of json.meshes[n.mesh].primitives) {
      if (p.attributes.JOINTS_0 == null) continue;
      const base = pos.length / 3;
      for (const v of readAcc(json, bin, p.attributes.POSITION)) pos.push(v);
      for (const v of readAcc(json, bin, p.attributes.JOINTS_0)) jnt.push(v);
      for (const v of readAcc(json, bin, p.attributes.WEIGHTS_0)) wgt.push(v);
      const idx = p.indices != null ? readAcc(json, bin, p.indices) : Array.from({ length: json.accessors[p.attributes.POSITION].count }, (_, k) => k);
      for (const i of idx) tris.push(base + i);
    }
  }
  const count = pos.length / 3;
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < count; i++) for (let c = 0; c < 3; c++) { lo[c] = Math.min(lo[c], pos[i * 3 + c]); hi[c] = Math.max(hi[c], pos[i * 3 + c]); }
  const span = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;
  const seen = new Map();
  const weld = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    const k = [0, 1, 2].map((c) => Math.round((pos[i * 3 + c] / span) * 20000)).join(',');
    if (!seen.has(k)) seen.set(k, i);
    weld[i] = seen.get(k);
  }
  const edges = new Map();
  for (let t = 0; t < tris.length; t += 3) {
    for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) {
      const i = tris[t + a], j = tris[t + b];
      const wa = Math.min(weld[i], weld[j]), wb = Math.max(weld[i], weld[j]);
      if (wa !== wb && !edges.has(wa * count + wb)) edges.set(wa * count + wb, [wa, wb]);
    }
  }
  const used = [];                                    // точки без повторов на швах
  for (let i = 0; i < count; i++) if (weld[i] === i) used.push(i);
  return { sk, used, joints: skin.joints, names: skin.joints.map((j) => json.nodes[j].name), ibm, pos, jnt, wgt, tris, weld, edges: [...edges.values()], count, lo, hi, span };
}

/**
 * Что тянется в движении: рёбра сетки, которые в каком-то кадре стали длиннее,
 * чем в покое, — и заметно (больше STRETCH.add роста), и во много раз
 * (STRETCH.times). Так видно «шипы»: вершину держит чужая кость. Складка на
 * локте или подмышке под этот порог не попадает.
 */
export const STRETCH = { add: 0.05, times: 2.5 };
export function stretch(m, clip) {
  const n = m.edges.length;
  const rest = deform(m);
  const len = (P, [i, j]) => Math.hypot(P[i * 3] - P[j * 3], P[i * 3 + 1] - P[j * 3 + 1], P[i * 3 + 2] - P[j * 3 + 2]);
  const L0 = m.edges.map((e) => len(rest, e));
  const bad = new Uint8Array(n);
  let top = null;
  for (let f = 0; f <= clip.frames; f++) {
    const P = deform(m, clip, f);
    for (let k = 0; k < n; k++) {
      const L = len(P, m.edges[k]);
      const add = L - L0[k];
      if (add < STRETCH.add * m.span || L < STRETCH.times * L0[k]) continue;
      bad[k] = 1;
      if (!top || add > top.add) top = { add, times: L / Math.max(L0[k], 1e-9), frame: f, edge: k };
    }
  }
  if (!top) return { edges: 0 };
  const [i, j] = m.edges[top.edge];
  const main = (v) => { let b = 0; for (let k = 1; k < 4; k++) if (m.wgt[v * 4 + k] > m.wgt[v * 4 + b]) b = k; return m.names[m.jnt[v * 4 + b]]; };
  return {
    edges: bad.reduce((a, b) => a + b, 0), times: +top.times.toFixed(1), cm: +(top.add * 100).toFixed(1), frame: top.frame,
    bones: [...new Set([main(i), main(j)])], at: [0, 1, 2].map((c) => +rest[i * 3 + c].toFixed(3)),
  };
}

// Подошвы: точки, которые держат стопа и носок. Самая низкая — в каждом кадре.
export function soles(m) {
  const list = [];
  for (let i = 0; i < m.count; i++) {
    if (m.weld[i] !== i) continue;
    let s = 0;
    for (let k = 0; k < 4; k++) if (/^(Left|Right)(Foot|Toes)$/.test(m.names[m.jnt[i * 4 + k]])) s += m.wgt[i * 4 + k];
    if (s > 0.1) list.push(i);           // пятку часто делят стопа и голень
  }
  return list;
}
export function soleLow(m, clip) {
  const list = soles(m);
  if (!list.length) return null;
  const out = [];
  for (let f = 0; f <= clip.frames; f++) {
    const P = deform(m, clip, f, list);
    let low = Infinity;
    for (const i of list) low = Math.min(low, P[i * 3 + 1]);
    out.push(low);
  }
  return out;
}

// Вершины в кадр f (без движения — поза покоя): Float64Array x,y,z подряд.
// only — номера нужных точек (остальные останутся нулями).
export function deform(m, clip = null, f = 0, only = m.used) {
  const W = worlds(m.sk, clip, f);
  const M = m.joints.map((j, k) => mmul(W.get(j), Array.from(m.ibm.subarray(k * 16, k * 16 + 16))));
  const out = new Float64Array(m.count * 3);
  for (const i of only) {
    const x = m.pos[i * 3], y = m.pos[i * 3 + 1], z = m.pos[i * 3 + 2];
    for (let k = 0; k < 4; k++) {
      const w = m.wgt[i * 4 + k];
      if (!w) continue;
      const q = M[m.jnt[i * 4 + k]];
      out[i * 3] += w * (q[0] * x + q[4] * y + q[8] * z + q[12]);
      out[i * 3 + 1] += w * (q[1] * x + q[5] * y + q[9] * z + q[13]);
      out[i * 3 + 2] += w * (q[2] * x + q[6] * y + q[10] * z + q[14]);
    }
  }
  return out;
}

/**
 * Привязанная модель + движение → GLB с одной анимацией (для Blender).
 * Каждый кадр — ключ, как в выгрузке студии.
 */
export function bakeGlb(skinFile, clip, out) {
  const sk = skeleton(skinFile);
  const { json } = sk;
  const parts = [sk.bin];
  let off = sk.bin.length + ((4 - (sk.bin.length % 4)) % 4);
  if (off > sk.bin.length) parts.push(Buffer.alloc(off - sk.bin.length));
  json.bufferViews ||= []; json.accessors ||= [];
  const push = (arr, type, count, extra = {}) => {
    const b = Buffer.from(new Float32Array(arr).buffer);
    json.bufferViews.push({ buffer: 0, byteOffset: off, byteLength: b.length });
    json.accessors.push({ bufferView: json.bufferViews.length - 1, componentType: 5126, count, type, ...extra });
    parts.push(b);
    off += b.length;
    return json.accessors.length - 1;
  };
  const n = clip.frames + 1;
  const times = Array.from({ length: n }, (_, i) => i / clip.fps);
  const input = push(times, 'SCALAR', n, { min: [0], max: [times[n - 1]] });
  const samplers = [], channels = [];
  for (const bone of Object.keys(clip.keys)) {
    const node = sk.byName.get(bone);
    if (node == null || !clip.keys[bone]?.length) continue;
    const q = [], p = [];
    const hasP = clip.keys[bone].some((k) => k.p);
    for (let f = 0; f < n; f++) {
      const s = sample(clip, bone, f);
      q.push(...s.q);
      if (hasP) p.push(...(s.p || json.nodes[node].translation || [0, 0, 0]));
    }
    samplers.push({ input, output: push(q, 'VEC4', n), interpolation: 'LINEAR' });
    channels.push({ sampler: samplers.length - 1, target: { node, path: 'rotation' } });
    if (hasP) {
      samplers.push({ input, output: push(p, 'VEC3', n), interpolation: 'LINEAR' });
      channels.push({ sampler: samplers.length - 1, target: { node, path: 'translation' } });
    }
  }
  json.animations = [{ name: 'check', samplers, channels }];
  const bin = Buffer.concat(parts);
  json.buffers[0].byteLength = bin.length + ((4 - (bin.length % 4)) % 4);
  writeGlb(out, json, bin);
}

/**
 * Замеры позы по кадрам — то, что на глаз легко пропустить. Оси модели:
 * Y вверх, лицом на +Z, левая сторона персонажа — +X.
 * rig — скелет студии (концы костей), floor — высота пола.
 * Возвращает строки для агента (пусто — замечаний нет).
 */
export function poseChecks(skinFile, clip, rig, floor = 0, mesh = null, fixed = new Set()) {
  const sk = skeleton(skinFile);
  const rest = worlds(sk);
  const bone = new Map(rig.bones.map((b) => [b.name, b]));
  // Конец кости в её осях — по позе покоя.
  const tailLocal = new Map();
  for (const b of rig.bones) {
    const i = sk.byName.get(b.name);
    if (i == null || !rig.joints[b.tail]) continue;
    tailLocal.set(b.name, apply(invRigid(rest.get(i)), rig.joints[b.tail]));
  }
  const at = (W, name) => { const i = sk.byName.get(name); return i == null ? null : [W.get(i)[12], W.get(i)[13], W.get(i)[14]]; };
  const tailAt = (W, name) => { const i = sk.byName.get(name); return i == null || !tailLocal.has(name) ? null : apply(W.get(i), tailLocal.get(name)); };
  const deg = (r) => Math.round((r * 180) / Math.PI);
  // Отведение плеча от тела во фронтальной плоскости (0° — рука вдоль тела).
  const abduction = (W, side) => {
    const h = at(W, side + 'UpperArm'), t = tailAt(W, side + 'UpperArm');
    if (!h || !t) return null;
    const dx = (t[0] - h[0]) * (side === 'Left' ? 1 : -1), dy = h[1] - t[1];
    return deg(Math.atan2(dx, dy));
  };
  const human = bone.has('Hips') && bone.has('LeftUpperArm');
  const lines = [];
  if (!human) return lines;
  const restAbd = abduction(rest, 'Left');
  const hipW = Math.abs((at(rest, 'LeftUpperLeg')?.[0] ?? 0) - (at(rest, 'RightUpperLeg')?.[0] ?? 0));
  let abd = { Left: [999, -999], Right: [999, -999] }, spread = 0;
  for (let f = 0; f <= clip.frames; f++) {
    const W = worlds(sk, clip, f);
    for (const s of ['Left', 'Right']) { const a = abduction(W, s); if (a != null) abd[s] = [Math.min(abd[s][0], a), Math.max(abd[s][1], a)]; }
    const fl = tailAt(W, 'LeftFoot') || at(W, 'LeftFoot'), fr = tailAt(W, 'RightFoot') || at(W, 'RightFoot');
    if (fl && fr) spread = Math.max(spread, Math.abs(fl[0] - fr[0]));
  }
  lines.push(`Руки: в покое (A-поза) плечо отведено от тела на ${restAbd}°. В движении: левое ${abd.Left[0]}…${abd.Left[1]}°, правое ${abd.Right[0]}…${abd.Right[1]}° (0° — рука вдоль тела).`);
  if (Number.isFinite(spread) && hipW > 0) lines.push(`Стопы: наибольший разнос по ширине ${spread.toFixed(2)} м при ширине таза ${hipW.toFixed(2)} м.`);
  // Пол — по самой сетке: кость стопы идёт внутри ботинка, подошва ниже неё.
  const lows = mesh ? soleLow(mesh, clip) : null;
  if (lows) {
    // Кадр стыка — чужая поза: его высоту называем отдельно и поднимать не просим.
    const mine = lows.map((v, f) => ({ v: v - floor, f })).filter((x) => !fixed.has(x.f));
    const low = mine.reduce((a, b) => (b.v < a.v ? b : a), mine[0] || { v: 0, f: 0 });
    const cm = (v) => (v * 100).toFixed(1);
    const spans = [];
    for (const x of mine) if (x.v < -0.005) { if (spans.at(-1)?.[1] === x.f - 1) spans.at(-1)[1] = x.f; else spans.push([x.f, x.f]); }
    lines.push(`Пол на высоте ${floor.toFixed(3)} м. Самая низкая точка подошвы — ${cm(low.v)} см от пола (кадр ${low.f}).`
      + (spans.length ? ` Подошва ПОД ПОЛОМ в кадрах ${spans.slice(0, 8).map(([a, b]) => (a === b ? a : `${a}–${b}`)).join(', ')}: подними таз или согни ногу только там.` : ' Под пол не уходит.'));
    for (const f of [...fixed].sort((a, b) => a - b)) if (lows[f] - floor < -0.005) lines.push(`Кадр ${f} — точная поза другого движения, в нём подошва на ${cm(floor - lows[f])} см ниже пола. Это не твоя ошибка: остальные кадры из-за него не поднимай.`);
    const step = Math.max(1, Math.round(clip.frames / 8));
    lines.push(`Высота нижней точки подошвы по кадрам, см: ${lows.map((v, f) => (f % step === 0 || f === clip.frames ? `${f}: ${cm(v - floor)}` : null)).filter(Boolean).join('; ')}. Опорная стопа должна стоять на 0, а не висеть.`);
    if (low.v > 0.02) lines.push(`Подошвы ни в одном кадре не касаются пола: ближе всего ${cm(low.v)} см.`);
  }
  const st = mesh ? stretch(mesh, clip) : null;
  if (st?.edges) lines.push(`Сетка рвётся: у ${st.bones.join(' / ')} рёбра вытянулись в ${st.times} раза (кадр ${st.frame}) — уменьши там поворот.`);
  return lines;
}
