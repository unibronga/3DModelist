// Та же ли это сетка: сравнить два GLB треугольник к треугольнику и перенести
// веса костей с одного на другой.
//
// Зачем. Модель привязали, потом покрасили: файл новый, сетка та же. Скелет,
// привязка и движения должны остаться — значит, веса берём со старой модели, а
// не считаем заново. Искать «ближайшую точку» нельзя: нож и ткань под ним
// касаются, а держат их разные кости. Поэтому ищем тот же треугольник.

import { readGlb, writeGlb, readAcc, skeleton, worlds, qnorm } from './anim-pose.mjs';

// three.js выбрасывает из имён узлов знаки, занятые в путях анимации.
export const cleanName = (n) => String(n || '').replace(/\s/g, '_').replace(/[[\].:/]/g, '');

const mul = (m, x, y, z) => [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];

/**
 * Модель одним списком углов треугольников, в мировых координатах.
 * turn — поворот вокруг вертикали, градусы (основа анимации могла быть
 * повёрнута лицом вперёд). Модель с костями — в позе покоя.
 */
export function solid(file, turn = 0) {
  const sk = skeleton(file);
  const { json, bin } = sk;
  const W = worlds(sk);
  const a = (turn * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const pos = [], uv = [], at = [];       // at: [часть, вершина] каждого угла
  const prims = [];
  let verts = 0, noUv = 0;
  json.nodes.forEach((n, ni) => {
    if (n.mesh == null) return;
    const skin = n.skin != null ? json.skins[n.skin] : null;
    const ibm = skin && skin.inverseBindMatrices != null ? readAcc(json, bin, skin.inverseBindMatrices) : null;
    const M = skin && skin.joints.map((j, k) => {
      const w = W.get(j);
      const b = ibm ? ibm.subarray(k * 16, k * 16 + 16) : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      const o = new Array(16).fill(0);
      for (let x = 0; x < 4; x++) for (let y = 0; y < 4; y++) for (let z = 0; z < 4; z++) o[x * 4 + y] += w[z * 4 + y] * b[x * 4 + z];
      return o;
    });
    for (const p of json.meshes[n.mesh].primitives) {
      if (p.mode != null && p.mode !== 4) continue;
      const P = readAcc(json, bin, p.attributes.POSITION);
      const T = p.attributes.TEXCOORD_0 != null ? readAcc(json, bin, p.attributes.TEXCOORD_0) : null;
      const J = skin && p.attributes.JOINTS_0 != null ? [readAcc(json, bin, p.attributes.JOINTS_0), readAcc(json, bin, p.attributes.WEIGHTS_0)] : null;
      const J1 = J && p.attributes.JOINTS_1 != null ? [readAcc(json, bin, p.attributes.JOINTS_1), readAcc(json, bin, p.attributes.WEIGHTS_1)] : null;
      const count = P.length / 3;
      const Q = new Float64Array(count * 3);
      const weights = J ? new Array(count) : null;
      for (let i = 0; i < count; i++) {
        let q;
        if (J) {
          const list = [];
          for (const [ji, jw] of J1 ? [J, J1] : [J]) for (let k = 0; k < 4; k++) if (jw[i * 4 + k] > 0) list.push([ji[i * 4 + k], jw[i * 4 + k]]);
          const sum = list.reduce((x, y) => x + y[1], 0) || 1;
          q = [0, 0, 0];
          for (const [j, w] of list) { const r = mul(M[j], P[i * 3], P[i * 3 + 1], P[i * 3 + 2]); for (let k = 0; k < 3; k++) q[k] += (r[k] * w) / sum; }
          weights[i] = list.map(([j, w]) => [cleanName(json.nodes[skin.joints[j]].name), w / sum]);
        } else q = mul(W.get(ni), P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
        Q[i * 3] = q[0] * c + q[2] * s; Q[i * 3 + 1] = q[1]; Q[i * 3 + 2] = -q[0] * s + q[2] * c;
      }
      const idx = p.indices != null ? readAcc(json, bin, p.indices) : Array.from({ length: count }, (_, k) => k);
      const id = prims.length;
      prims.push({ p, skin, weights, count });
      verts += count;
      if (!T) noUv += idx.length;
      for (const i of idx) {
        pos.push(Q[i * 3], Q[i * 3 + 1], Q[i * 3 + 2]);
        uv.push(T ? T[i * 2] : 0, T ? T[i * 2 + 1] : 0);
        at.push([id, i]);
      }
    }
  });
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i++) { lo[i % 3] = Math.min(lo[i % 3], pos[i]); hi[i % 3] = Math.max(hi[i % 3], pos[i]); }
  const size = hi.map((v, k) => v - lo[k]);
  return { json, bin, pos, uv, at, prims, verts, tris: at.length / 3, lo, hi, size, span: Math.max(...size) || 1, hasUv: noUv === 0 && at.length > 0 };
}

const round = (v) => v.map((x) => +x.toFixed(3));

/**
 * Одна ли это сетка. map[угол b] = угол a; diff — чем разошлись (числа для отчёта).
 */
export function compare(a, b) {
  const diff = {};
  if (a.tris !== b.tris) diff.triangles = { model: a.tris, file: b.tris };
  const eps = a.span * 2e-4;
  if (a.size.some((v, k) => Math.abs(v - b.size[k]) > eps * 2)) diff.size_m = { model: round(a.size), file: round(b.size) };

  // Точки обеих моделей — под общими номерами.
  const cell = eps * 2;
  const grid = new Map();
  const pts = [];
  const find = (x, y, z, add) => {
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell), cz = Math.floor(z / cell);
    for (let i = cx - 1; i <= cx + 1; i++) for (let j = cy - 1; j <= cy + 1; j++) for (let k = cz - 1; k <= cz + 1; k++) {
      for (const n of grid.get(`${i},${j},${k}`) || []) {
        const p = pts[n];
        if (Math.abs(p[0] - x) <= eps && Math.abs(p[1] - y) <= eps && Math.abs(p[2] - z) <= eps) return n;
      }
    }
    if (!add) return -1;
    const key = `${cx},${cy},${cz}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(pts.length);
    return pts.push([x, y, z]) - 1;
  };
  const ids = (m, add) => Array.from({ length: m.at.length }, (_, i) => find(m.pos[i * 3], m.pos[i * 3 + 1], m.pos[i * 3 + 2], add));
  const ia = ids(a, true);
  const ib = ids(b, false);
  const lost = new Set();
  ib.forEach((n, i) => { if (n < 0) lost.add(`${b.pos[i * 3].toFixed(4)},${b.pos[i * 3 + 1].toFixed(4)},${b.pos[i * 3 + 2].toFixed(4)}`); });
  if (lost.size) diff.moved_points = { count: lost.size, first_at: [...lost][0].split(',').map(Number) };

  // Треугольник к треугольнику: начало — с наименьшей точки, обход сохраняем.
  const turnOf = (x, y, z) => (x <= y && x <= z ? 0 : y <= z ? 1 : 2);
  const table = new Map();
  for (let t = 0; t < ia.length; t += 3) {
    const r = turnOf(ia[t], ia[t + 1], ia[t + 2]);
    const key = `${ia[t + r]},${ia[t + ((r + 1) % 3)]},${ia[t + ((r + 2) % 3)]}`;
    if (!table.has(key)) table.set(key, []);
    table.get(key).push([t, r]);
  }
  const map = new Int32Array(ib.length).fill(-1);
  let missing = 0, first = null;
  for (let t = 0; t < ib.length; t += 3) {
    const r = turnOf(ib[t], ib[t + 1], ib[t + 2]);
    const list = ib[t] < 0 || ib[t + 1] < 0 || ib[t + 2] < 0 ? null : table.get(`${ib[t + r]},${ib[t + ((r + 1) % 3)]},${ib[t + ((r + 2) % 3)]}`);
    if (!list?.length) { missing++; first ??= round([b.pos[t * 3], b.pos[t * 3 + 1], b.pos[t * 3 + 2]]); continue; }
    const [s, q] = list.shift();
    for (let k = 0; k < 3; k++) map[t + ((r + k) % 3)] = s + ((q + k) % 3);
  }
  if (missing) diff.different_triangles = { count: missing, of: b.tris, first_at: first };

  if (a.hasUv && !b.hasUv) diff.uv = { model: true, file: false };
  else if (a.hasUv) {
    let bad = 0;
    for (let i = 0; i < map.length; i++) {
      if (map[i] >= 0 && Math.hypot(a.uv[map[i] * 2] - b.uv[i * 2], a.uv[map[i] * 2 + 1] - b.uv[i * 2 + 1]) > 5e-4) bad++;
    }
    if (bad) diff.uv = { different_corners: bad, of: map.length };
  }
  return { same: !Object.keys(diff).length, diff, map };
}

/**
 * Веса с модели source (solid) — в привязанный файл target: каждая вершина
 * берёт веса того же угла того же треугольника. false — кости не те или сетка
 * не та; файл тогда не тронут.
 */
export function carryWeights(target, source) {
  const b = solid(target);
  const { same, diff, map } = compare(source, b);
  if (!same && Object.keys(diff).some((k) => k !== 'uv')) return false;
  const put = b.prims.map((x) => new Array(x.count));
  for (let i = 0; i < map.length; i++) {
    const [pr, v] = b.at[i];
    if (put[pr][v]) continue;
    const [sp, sv] = source.at[map[i]];
    put[pr][v] = source.prims[sp].weights?.[sv];
    if (!put[pr][v]?.length) return false;
  }
  const bin = Buffer.from(b.bin);
  const writer = (acc) => {
    const A = b.json.accessors[acc];
    const v = b.json.bufferViews[A.bufferView];
    const bytes = { 5121: 1, 5123: 2, 5126: 4 }[A.componentType];
    const step = v.byteStride || bytes * 4;
    const base = (v.byteOffset || 0) + (A.byteOffset || 0);
    return (i, k, x) => {
      const o = base + i * step + k * bytes;
      if (A.componentType === 5126) bin.writeFloatLE(x, o);
      else if (A.componentType === 5123) bin.writeUInt16LE(A.normalized ? Math.round(x * 65535) : x, o);
      else bin.writeUInt8(A.normalized ? Math.round(x * 255) : x, o);
    };
  };
  for (let pr = 0; pr < b.prims.length; pr++) {
    const { p, skin, count } = b.prims[pr];
    if (!skin) return false;
    const index = new Map(skin.joints.map((j, k) => [cleanName(b.json.nodes[j].name), k]));
    const J = writer(p.attributes.JOINTS_0), W = writer(p.attributes.WEIGHTS_0);
    for (let i = 0; i < count; i++) {
      if (!put[pr][i]) continue;                         // вершина без граней
      const list = put[pr][i].slice().sort((x, y) => y[1] - x[1]).slice(0, 4);
      if (list.some(([n]) => !index.has(n))) return false;
      const sum = list.reduce((x, y) => x + y[1], 0) || 1;
      for (let k = 0; k < 4; k++) { J(i, k, list[k] ? index.get(list[k][0]) : 0); W(i, k, list[k] ? list[k][1] / sum : 0); }
    }
  }
  writeGlb(target, b.json, bin);
  return true;
}

/** Что за модель в файле: покраска, материалы, скелет, движения, размер. */
export function facts(file) {
  const { json } = readGlb(file);
  const used = new Set((json.meshes || []).flatMap((m) => m.primitives.map((p) => p.material)).filter((x) => x != null));
  const mats = [...used].map((i) => json.materials[i]);
  return {
    has_texture: mats.some((m) => m.pbrMetallicRoughness?.baseColorTexture || m.extensions?.KHR_materials_pbrSpecularGlossiness?.diffuseTexture),
    materials: mats.length,
    file_has_skeleton: !!json.skins?.length,
    file_motions: (json.animations || []).map((a) => a.name || ''),
  };
}

// ── движения на другие оси костей ───────────────────────────────────────────
const mm = (a, b) => { const o = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o; };
function inv(m) {                          // обратная к повороту, сдвигу и масштабу
  const [a, b, c, d, e, f, g, h, i] = [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]];
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
  const k = 1 / (a * A + b * B + c * C);
  const r = [A, c * h - b * i, b * f - c * e, B, a * i - c * g, c * d - a * f, C, b * g - a * h, a * e - b * d].map((x) => x * k);   // по строкам
  const t = [0, 1, 2].map((q) => -(r[q * 3] * m[12] + r[q * 3 + 1] * m[13] + r[q * 3 + 2] * m[14]));
  return [r[0], r[3], r[6], 0, r[1], r[4], r[7], 0, r[2], r[5], r[8], 0, ...t, 1];
}
function quat(m) {
  const n = [0, 1, 2].map((c) => Math.hypot(m[c * 4], m[c * 4 + 1], m[c * 4 + 2]) || 1);
  const R = (r, c) => m[c * 4 + r] / n[c];
  const t = R(0, 0) + R(1, 1) + R(2, 2);
  let q;
  if (t > 0) { const s = Math.sqrt(t + 1) * 2; q = [(R(2, 1) - R(1, 2)) / s, (R(0, 2) - R(2, 0)) / s, (R(1, 0) - R(0, 1)) / s, s / 4]; } else {
    const i = R(0, 0) > R(1, 1) && R(0, 0) > R(2, 2) ? 0 : R(1, 1) > R(2, 2) ? 1 : 2, j = (i + 1) % 3, k = (i + 2) % 3;
    const s = Math.sqrt(1 + R(i, i) - R(j, j) - R(k, k)) * 2;
    q = [0, 0, 0, (R(k, j) - R(j, k)) / s];
    q[i] = s / 4; q[j] = (R(j, i) + R(i, j)) / s; q[k] = (R(k, i) + R(i, k)) / s;
  }
  return qnorm(q);
}
const qm = (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];

function boneFrames(file, turn = 0) {
  const sk = skeleton(file);
  const W = worlds(sk);
  const a = (turn * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const R = [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
  const out = new Map();
  for (const j of sk.joints) {
    const up = sk.parent.get(j);
    out.set(cleanName(sk.json.nodes[j].name), {
      W: mm(R, W.get(j)), P: up == null ? R : mm(R, W.get(up)), parent: sk.joints.has(up) ? cleanName(sk.json.nodes[up].name) : null,
      t: sk.json.nodes[j].translation || [0, 0, 0],
    });
  }
  return out;
}

/**
 * Движения из файла, где кости повёрнуты вокруг себя иначе, чем их строит
 * студия (чужой экспорт): ключи переводятся в оси костей привязанной модели.
 * Поворот от позы покоя в мире остаётся тем же; поправка у кости постоянная,
 * поэтому плавность между ключами не меняется. Оси те же — ключи не трогаем.
 */
export function fitClips(clips, from, turn, skin) {
  const src = boneFrames(from, turn), dst = boneFrames(skin);
  const fix = new Map();
  let same = true;
  for (const [n, d] of dst) {
    const s = src.get(n);
    if (!s) continue;
    const own = mm(inv(s.W), d.W);
    const up = d.parent && src.get(d.parent) ? mm(inv(src.get(d.parent).W), dst.get(d.parent).W) : mm(inv(s.P), d.P);
    fix.set(n, { own: quat(own), up: quat(up), upM: inv(up), rest: d.t, root: !d.parent });
    if ([own, up].some((m) => Math.abs(quat(m)[3]) < 0.99999 || Math.abs(Math.hypot(m[0], m[1], m[2]) - 1) > 1e-3)) same = false;
  }
  if (same) return clips;
  return clips.map((c) => ({
    ...c,
    keys: Object.fromEntries(Object.entries(c.keys).map(([n, list]) => {
      const x = fix.get(n);
      if (!x) return [n, list];
      const u = [-x.up[0], -x.up[1], -x.up[2], x.up[3]];
      const keys = list.map((k) => ({
        ...k, q: qnorm(qm(qm(u, k.q), x.own)).map((v) => +v.toFixed(6)),
        ...(k.p ? { p: mul(x.upM, ...k.p).map((v) => +v.toFixed(6)) } : {}),
      }));
      // Файлы пишут место каждой кости, даже если она не сдвигается, — лишнее.
      if (!x.root && keys.every((k) => !k.p || Math.hypot(...k.p.map((v, i) => v - x.rest[i])) < 2e-3)) keys.forEach((k) => delete k.p);
      return [n, keys];
    })),
  }));
}
