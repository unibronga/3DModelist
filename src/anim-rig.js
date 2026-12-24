// Скелет «Человек» по пяти точкам — как авто-риг Mixamo: подбородок, запястье,
// локоть, колено, пах. Вторая сторона — зеркально. Точки и суставы — в
// координатах модели (glTF: Y вверх, лицом на +Z, левая сторона персонажа —
// +X). Имена костей — как у Unity Humanoid: Unity и Godot узнают их сами.

export const HUMAN_POINTS = ['chin', 'wrist', 'elbow', 'knee', 'groin'];
export const MIRRORED = new Set(['wrist', 'elbow', 'knee']);

// Кость: имя, родитель, сустав-начало, сустав-конец.
const SIDE = (s) => [
  [`${s}Shoulder`, 'Chest', `clav.${s[0]}`, `shoulder.${s[0]}`],
  [`${s}UpperArm`, `${s}Shoulder`, `shoulder.${s[0]}`, `elbow.${s[0]}`],
  [`${s}LowerArm`, `${s}UpperArm`, `elbow.${s[0]}`, `wrist.${s[0]}`],
  [`${s}Hand`, `${s}LowerArm`, `wrist.${s[0]}`, `handEnd.${s[0]}`],
  [`${s}UpperLeg`, 'Hips', `hip.${s[0]}`, `knee.${s[0]}`],
  [`${s}LowerLeg`, `${s}UpperLeg`, `knee.${s[0]}`, `ankle.${s[0]}`],
  [`${s}Foot`, `${s}LowerLeg`, `ankle.${s[0]}`, `toe.${s[0]}`],
  [`${s}Toes`, `${s}Foot`, `toe.${s[0]}`, `toeEnd.${s[0]}`],
];
export const HUMAN_BONES = [
  ['Hips', null, 'hips', 'spine'],
  ['Spine', 'Hips', 'spine', 'chest'],
  ['Chest', 'Spine', 'chest', 'neck'],
  ['Neck', 'Chest', 'neck', 'head'],
  ['Head', 'Neck', 'head', 'headTop'],
  ...SIDE('Left'),
  ...SIDE('Right'),
].map(([name, parent, head, tail]) => ({ name, parent, head, tail }));

const add = (a, b) => a.map((v, i) => v + b[i]);
const sub = (a, b) => a.map((v, i) => v - b[i]);
const mul = (a, k) => a.map((v) => v * k);
const len = (a) => Math.hypot(...a);
const norm = (a) => mul(a, 1 / (len(a) || 1));
const lerp = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

// Ось симметрии — по подбородку и паху (они посередине тела).
export function centerX(markers) {
  return (markers.chin[0] + markers.groin[0]) / 2;
}

// Точка на другой стороне тела.
export const mirror = (p, cx) => [2 * cx - p[0], p[1], p[2]];

// Суставы по точкам. box — габариты модели: {min:[x,y,z], max:[x,y,z]}.
export function buildHuman(markers, box) {
  const cx = centerX(markers);
  const C = markers.chin;
  const G = markers.groin;
  const floor = box.min[1];
  const top = box.max[1];
  const H = C[1] - G[1];                       // от паха до подбородка
  const zc = (C[2] + G[2]) / 2;
  const j = {};
  j.hips = [cx, G[1] + 0.1 * H, G[2]];
  j.spine = [cx, G[1] + 0.38 * H, zc];
  j.chest = [cx, G[1] + 0.66 * H, zc];
  j.neck = [cx, C[1] - 0.12 * H, (zc + C[2]) / 2];
  j.head = [cx, C[1], C[2]];
  j.headTop = [cx, top, C[2]];

  // Каждая точка — на свою сторону по своему месту: запястье могли поставить
  // на левой руке, а колено — на правой ноге (так и было у Kian 13.10, и ноги
  // вышли подписаны наоборот). Левая сторона персонажа — +X.
  const toL = (p) => (p[0] >= cx ? p : mirror(p, cx));
  const sides = { L: (p) => toL(p), R: (p) => mirror(toL(p), cx) };
  for (const s of ['L', 'R']) {
    const f = sides[s];
    const W = f(markers.wrist);
    const E = f(markers.elbow);
    const K = f(markers.knee);
    const sign = s === 'L' ? 1 : -1;
    const fore = len(sub(W, E));
    // Плечо — на продолжении предплечья за локоть, не ближе к оси, чем полпути до локтя.
    let sh = add(E, mul(norm(sub(E, W)), fore));
    const minOff = Math.abs(E[0] - cx) * 0.45;
    if ((sh[0] - cx) * sign < minOff) sh = [cx + sign * minOff, sh[1], sh[2]];
    sh = [sh[0], Math.min(sh[1], j.neck[1]), (sh[2] + zc) / 2];
    j[`shoulder.${s}`] = sh;
    j[`clav.${s}`] = [cx + sign * Math.abs(sh[0] - cx) * 0.2, sh[1], zc];
    j[`elbow.${s}`] = E;
    j[`wrist.${s}`] = W;
    j[`handEnd.${s}`] = add(W, mul(norm(sub(W, E)), fore * 0.5));
    const leg = K[1] - floor;
    j[`hip.${s}`] = [K[0], j.hips[1] - 0.06 * H, G[2]];
    j[`knee.${s}`] = K;
    j[`ankle.${s}`] = [K[0], floor + leg * 0.3, K[2]];
    j[`toe.${s}`] = [K[0], floor + leg * 0.08, K[2] + leg * 0.35];
    j[`toeEnd.${s}`] = [K[0], floor + leg * 0.06, K[2] + leg * 0.55];
  }
  return j;
}

// Сторона сустава или кости: L — левая персонажа (+X), R — правая, C — ось.
// «Человек»: elbow.L, LeftUpperArm; свои кости и суставы: j3_L, Bone3_L.
export const sideOf = (id) => (/^Left|[._]L$/.test(id) ? 'L' : /^Right|[._]R$/.test(id) ? 'R' : 'C');
// Пара на другой стороне: elbow.L ↔ elbow.R, j3_L ↔ j3_R; у осевых — null.
export const pairOf = (id) => (/[._]L$/.test(id) ? id.slice(0, -1) + 'R' : /[._]R$/.test(id) ? id.slice(0, -1) + 'L' : null);
export const pairBone = (name) => (/^Left/.test(name) ? name.replace(/^Left/, 'Right') : /^Right/.test(name) ? name.replace(/^Right/, 'Left') : pairOf(name));

export { lerp };

// ── пальцы варежкой ─────────────────────────────────────────────────────────
// Две кости на кисть: четыре пальца вместе (Fingers) и большой (Thumb) — хватит,
// чтобы сжать кулак и взять предмет. Места — по форме самой кисти: точки
// модели за запястьем, одним куском с ладонью. Кончики пальцев ищем по
// поверхности: это места, дальше которых от запястья идти некуда. Большой
// палец — кончик, что ближе к запястью и в стороне от остальных. Направление не
// угадываем: у одних моделей он смотрит вперёд, у других — к бедру (merc_1:
// правило «вперёд» принимало за палец браслет и теряло левую кисть).
//
// pts — точки модели [x,y,z], tris — тройки номеров точек (для кусков),
// wrist/handEnd — сустав запястья и прежний конец кисти.
// Возвращает { knuckle, fingersEnd, thumb, thumbEnd } или null.
export function handFingers(pts, tris, wrist, handEnd) {
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const L0 = len(sub(handEnd, wrist));
  if (!(L0 > 0)) return null;
  const axis = norm(sub(handEnd, wrist));
  const tOf = (p) => dot(sub(p, wrist), axis);
  const radial = (p) => len(sub(sub(p, wrist), mul(axis, tOf(p))));
  // Область кисти: за запястьем, не дальше трёх длин кисти, недалеко от оси.
  const inRegion = (p) => { const tt = tOf(p); return tt > -0.05 * L0 && tt < 3 * L0 && radial(p) < 1.4 * L0; };
  // Сетка разрезана по швам: точки в одном месте — одна вершина (по размеру кисти).
  const q = 2000 / L0;
  const ids = new Map();
  const verts = [];
  const near = [];
  const vid = (p) => {
    const k = p.map((v) => Math.round(v * q / 10)).join(',');
    if (!ids.has(k)) { ids.set(k, verts.length); verts.push(p); near.push(new Map()); }
    return ids.get(k);
  };
  for (let i = 0; i < tris.length; i += 3) {
    const tri = [pts[tris[i]], pts[tris[i + 1]], pts[tris[i + 2]]];
    if (!tri.every(inRegion)) continue;
    const v = tri.map(vid);
    for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) {
      if (v[a] === v[b]) continue;
      const d = len(sub(tri[a], tri[b]));
      near[v[a]].set(v[b], d);
      near[v[b]].set(v[a], d);
    }
  }
  if (!verts.length) return null;
  // Кисть — всё, что связано с точкой у середины ладони.
  const palm = add(wrist, mul(axis, L0 * 0.5));
  const start = verts.reduce((m, p, i) => (len(sub(p, palm)) < len(sub(verts[m], palm)) ? i : m), 0);
  const hand = [];
  const seen = new Set([start]);
  for (const stack = [start]; stack.length;) {
    const i = stack.pop();
    hand.push(i);
    for (const j of near[i].keys()) if (!seen.has(j)) { seen.add(j); stack.push(j); }
  }
  if (hand.length < 12) return null;
  const T = Math.max(...hand.map((i) => tOf(verts[i])));
  if (!(T > 0.3 * L0)) return null;
  const mean = (list) => mul(list.reduce((s, i) => add(s, verts[i]), [0, 0, 0]), 1 / list.length);
  const slab = (a, b) => { const s = hand.filter((i) => { const tt = tOf(verts[i]) / T; return tt >= a && tt <= b; }); return s.length ? s : null; };

  // Путь по поверхности от запястья до каждой точки кисти.
  const dist = new Map(hand.map((i) => [i, tOf(verts[i]) < 0.12 * T ? 0 : Infinity]));
  const prev = new Map();
  for (const todo = new Set(hand); todo.size;) {
    let i = -1;
    for (const k of todo) if (i < 0 || dist.get(k) < dist.get(i)) i = k;
    todo.delete(i);
    if (dist.get(i) === Infinity) break;
    for (const [j, d] of near[i]) if (dist.get(i) + d < dist.get(j)) { dist.set(j, dist.get(i) + d); prev.set(j, i); }
  }
  // Кончики: дальше соседей от запястья; близкие (один палец) — в один.
  const far = Math.max(...hand.map((i) => dist.get(i)).filter(Number.isFinite));
  const tips = [];
  for (const i of hand.filter((k) => dist.get(k) > 0.3 * far && Number.isFinite(dist.get(k))
    && [...near[k].keys()].every((j) => dist.get(j) <= dist.get(k))).sort((a, b) => dist.get(b) - dist.get(a))) {
    if (tips.every((k) => len(sub(verts[k], verts[i])) > 0.14 * T)) tips.push(i);
  }

  const long = tips.filter((i) => tOf(verts[i]) > 0.75 * T);
  const tipC = long.length ? mean(long) : mean(slab(0.88, 1) || hand);
  // Большой палец: кончается раньше остальных, в стороне от них. Из нескольких — самый в стороне.
  const aside = (i) => { const d = sub(verts[i], tipC); return len(sub(d, mul(axis, dot(d, axis)))); };
  const cand = tips.filter((i) => { const tt = tOf(verts[i]) / T; return tt > 0.25 && tt < 0.9 && aside(i) > 0.2 * T && !long.slice(0, 1).includes(i); })
    .sort((a, b) => aside(b) - aside(a));
  if (!cand.length) return null;
  const tip = cand[0];
  // Основание пальца — назад по поверхности от кончика; внутрь — середина точек рядом.
  let base = tip;
  const back = Math.min(0.5 * T, dist.get(tip) * 0.75);
  while (prev.has(base) && dist.get(tip) - dist.get(base) < back) base = prev.get(base);
  const round = (at, r) => { const s = hand.filter((i) => len(sub(verts[i], at)) < r); return s.length > 2 ? mean(s) : at; };
  const thumb = round(verts[base], 0.2 * T);
  const thumbEnd = round(verts[tip], 0.08 * T);
  if (len(sub(thumbEnd, thumb)) < 0.15 * L0) return null;

  // Четыре пальца: костяшки — середина ладони без большого, конец — у кончиков.
  const free = (list) => { const s = list?.filter((i) => len(sub(verts[i], verts[tip])) > 0.25 * T); return s?.length ? s : list; };
  const knuckleSlab = free(slab(0.42, 0.58));
  const tipSlab = free(slab(0.88, 1));
  if (!knuckleSlab || !tipSlab) return null;
  return { knuckle: mean(knuckleSlab), fingersEnd: long.length > 1 ? mean(long.filter((i) => i !== tip)) : mean(tipSlab), thumb, thumbEnd };
}

// Пальцы обеих кистей «Человека». Одна не нашлась (кисть закрыта, сетка
// рваная) — берём зеркально с другой: у скелета всегда обе или ни одной.
export function bothFingers(pts, tris, joints, cx) {
  const L = handFingers(pts, tris, joints['wrist.L'], joints['handEnd.L']);
  const R = handFingers(pts, tris, joints['wrist.R'], joints['handEnd.R']);
  const flip = (r) => r && Object.fromEntries(Object.entries(r).map(([k, p]) => [k, mirror(p, cx)]));
  return { L: L || flip(R), R: R || flip(L) };
}
