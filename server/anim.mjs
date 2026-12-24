// Анимация готовой модели: основа, скелет, привязка к модели (Blender без
// окна), движения и паки. Всё — в <папка>/anim/<модель>/, сама модель в out/
// не меняется:
//   base.glb, base.json   модель лицом вперёд, без старых костей (+ поворот)
//   rig.json              точки, суставы и кости скелета (координаты glTF)
//   skin.glb, skin.json   модель с костями и весами (+ отчёт привязки)
//   clips/<id>.json       движения; packs.json — паки

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ws } from './store.mjs';
import { library } from './library.mjs';
import { load, exists } from './settings.mjs';
import { UserError } from './errors.mjs';
import { runAnimAgent } from './agent.mjs';
import { bakeGlb, poseChecks, sample, skinMesh, soles, soleLow, stretch, tidySkin } from './anim-pose.mjs';
import { carryWeights, compare, fitClips, solid } from './mesh-match.mjs';
import { convert } from './blender.mjs';
import os from 'node:os';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const py = (name) => fs.readFileSync(path.join(HERE, 'py', name), 'utf8');

const dirOf = (name) => path.join(ws(), 'anim', name);
// Имя кости: буквы любого алфавита, цифры и _ (точка и пробел ломают имена в three.js).
const BONE_NAME = /^[\p{L}\p{N}_]{1,40}$/u;
const rel = (abs) => path.relative(ws(), abs).split(path.sep).join('/');

function readJson(abs, def = null) {
  try { return JSON.parse(fs.readFileSync(abs, 'utf8')); } catch { return def; }
}
function writeJson(abs, v) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs + '.tmp', JSON.stringify(v, null, 1));
  fs.renameSync(abs + '.tmp', abs);
}

// Готовая модель из библиотеки: имя папки в out/.
function model(name) {
  const m = /^[\w.-]+$/.test(name) && !name.startsWith('.') ? library().find((x) => x.name === name) : null;
  if (!m) throw new UserError('noModel');
  return m;
}
// Какой файл модели — главный. Свой GLB; у модели генератора — GLB в метрах,
// что студия сделала из сырого (gen_*/<модель>.glb); сырой файл генератора
// ростом ровно 1 м — только если больше ничего нет: по алфавиту он первый,
// и до 0.10 анимация выгружалась ростом 1 м вместо 1,8.
export const mainFile = (m) => {
  const glb = m.files.filter((f) => /\.glb$/i.test(f.path));
  return (glb.find((f) => !f.path.includes('/gen_')) || glb.find((f) => path.basename(f.path) === `${m.name}.glb`) || glb[0] || m.files[0]).path;
};

function fileInfo(abs) {
  try { return { path: rel(abs), t: Math.round(fs.statSync(abs).mtimeMs) }; } catch { return null; }
}

// Одно задание Blender на модель за раз.
const busy = new Map();

// Скелет «Человека», где кости подписаны не своей стороной (Left стоит на −X):
// так строил «Человек по точкам» до 0.8.3, если запястье и колено ставили на
// разных сторонах. Имена меняются местами везде — скелет, модель с костями,
// ключи движений; сами кости и движения не меняются. Левая сторона — +X.
function fixSides(name) {
  const d = dirOf(name);
  const rig = readJson(path.join(d, 'rig.json'));
  if (!rig || rig.type !== 'human' || !Array.isArray(rig.bones)) return;
  const cx = Number.isFinite(rig.cx) ? rig.cx : 0;
  const sideAt = (id) => { const p = rig.joints[id]; return !p || Math.abs(p[0] - cx) < 0.01 ? null : p[0] > cx ? 'Left' : 'Right'; };
  const other = (n) => (/^Left/.test(n) ? n.replace(/^Left/, 'Right') : n.replace(/^Right/, 'Left'));
  const wrong = new Set();
  for (const b of rig.bones) {
    const m = /^(Left|Right)/.exec(b.name);
    const s = m && (sideAt(b.head) || sideAt(b.tail));
    if (m && s && s !== m[1]) { wrong.add(b.name); wrong.add(other(b.name)); }
  }
  if (!wrong.size) return;
  const map = new Map([...wrong].map((n) => [n, other(n)]));
  const ren = (n) => map.get(n) ?? n;
  // Точки тех же костей: .L ↔ .R по месту.
  const jmap = new Map();
  for (const b of rig.bones) {
    if (!wrong.has(b.name)) continue;
    for (const id of [b.head, b.tail]) {
      const m = /^(.*)\.(L|R)$/.exec(id);
      const s = sideAt(id);
      if (m && s && s[0] !== m[2]) jmap.set(id, `${m[1]}.${m[2] === 'L' ? 'R' : 'L'}`);
    }
  }
  const jr = (id) => jmap.get(id) ?? id;
  rig.bones = rig.bones.map((b) => ({ ...b, name: ren(b.name), parent: b.parent && ren(b.parent), head: jr(b.head), tail: jr(b.tail) }));
  rig.joints = Object.fromEntries(Object.entries(rig.joints).map(([k, v]) => [jr(k), v]));
  writeJson(path.join(d, 'rig.json'), rig);
  const skin = path.join(d, 'skin.glb');
  if (fs.existsSync(skin)) renameManyInGlb(skin, map);
  let files = [];
  try { files = fs.readdirSync(path.join(d, 'clips')).filter((f) => f.endsWith('.json')); } catch { /* движений нет */ }
  for (const f of files) {
    const p = path.join(d, 'clips', f);
    const c = readJson(p);
    if (!c?.keys) continue;
    c.keys = Object.fromEntries(Object.entries(c.keys).map(([k, v]) => [ren(k), v]));
    if (c.undo?.keys) c.undo.keys = Object.fromEntries(Object.entries(c.undo.keys).map(([k, v]) => [ren(k), v]));
    writeJson(p, c);
  }
}

export function state(name) {
  const m = model(name);
  const d = dirOf(name);
  try { fixSides(name); } catch { /* скелет кривой — покажем как есть */ }
  const clips = [];
  try {
    for (const f of fs.readdirSync(path.join(d, 'clips'))) {
      if (f.endsWith('.json')) { const c = readJson(path.join(d, 'clips', f)); if (c) clips.push(c); }
    }
  } catch { /* движений ещё нет */ }
  clips.sort((a, b) => (a.created || 0) - (b.created || 0));
  return {
    name,
    source: mainFile(m),
    base: fileInfo(path.join(d, 'base.glb')),
    turn: readJson(path.join(d, 'base.json'), {}).turn ?? null,
    baseV: readJson(path.join(d, 'base.json'), {}).v || 1,     // 2 — лево и право по симметрии, 3 — в метрах модели
    rig: readJson(path.join(d, 'rig.json')),
    skin: fileInfo(path.join(d, 'skin.glb')),
    report: readJson(path.join(d, 'skin.json')),
    clips,
    packs: readJson(path.join(d, 'packs.json'), []),
    busy: busy.get(name) || null,
  };
}

// Blender без окна с кодом из server/py и аргументами после «--».
function runPy(file, args, timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    const bin = load().blender.bin;
    if (!exists(bin)) { reject(new UserError('blNotFound')); return; }
    const p = spawn(bin, ['--background', '--factory-startup', '--python-expr', py(file), '--', ...args],
      { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stderr.on('data', (c) => { err = (err + c).slice(-3000); });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new UserError('animFail', { msg: err.trim().split('\n').filter(Boolean).slice(-1)[0] || `код ${code}` }));
    });
  });
}

async function job(name, kind, fn) {
  if (busy.has(name)) throw new UserError('animBusy');
  busy.set(name, kind);
  try { return await fn(); } finally { busy.delete(name); }
}

// Основа: модель лицом вперёд. turn — 'auto' или градусы. Модель повернулась —
// скелет поворачивается вместе с ней (не пропадает), привязка считается заново.
export function prepare(name, turn = 'auto') {
  const m = model(name);
  const d = dirOf(name);
  fs.mkdirSync(d, { recursive: true });
  return job(name, 'prepare', async () => {
    const old = readJson(path.join(d, 'base.json'), null);
    if (old && (old.v || 1) < 3 && fs.existsSync(path.join(d, 'base.glb'))) {
      await toMeters(name, m, old);
      if ((old.v || 1) === 2 && turn === 'auto') return state(name);   // поворот уже верный — не трогаем
    }
    const was = readJson(path.join(d, 'base.json'), null)?.turn ?? null;
    await runPy('anim_base.py', [path.join(ws(), mainFile(m)), path.join(d, 'base.glb'), String(turn), path.join(d, 'base.json')], 120000);
    const now = readJson(path.join(d, 'base.json'), {}).turn ?? 0;
    const rig = readJson(path.join(d, 'rig.json'));
    if (rig && was != null && now !== was) {
      const turnPoint = rotator(now - was);
      for (const k of Object.keys(rig.joints || {})) rig.joints[k] = turnPoint(rig.joints[k]);
      for (const k of Object.keys(rig.markers || {})) rig.markers[k] = turnPoint(rig.markers[k]);
      rig.cx = null;                                   // ось симметрии — снова по модели
      writeJson(path.join(d, 'rig.json'), rig);
    } else if (rig && was == null) fs.rmSync(path.join(d, 'rig.json'), { force: true });
    if (now !== was) for (const f of ['skin.glb', 'skin.json']) fs.rmSync(path.join(d, f), { force: true });
    return state(name);
  });
}

// Основа до 0.10 могла быть собрана из сырого файла генератора — ростом 1 м,
// с полом посередине. Сверяем её с главным файлом модели: та же — только
// отметка версии; другой масштаб — основа заново, а скелет, движения и привязка
// переводятся в метры модели. Прежние файлы — в anim/<модель>/before_meters/.
async function toMeters(name, m, old) {
  const d = dirOf(name);
  const at = (f) => path.join(d, f);
  const mark = (turn) => writeJson(at('base.json'), { ...old, turn, v: Math.max(3, old.v || 1) });
  const tmpBase = at('base.tmp.glb');
  const tmpJson = at('base.tmp.json');
  const clean = () => { for (const f of [tmpBase, tmpJson, at('skin.tmp.glb'), at('skin.tmp.json'), at('rig.tmp.json')]) fs.rmSync(f, { force: true }); };
  try {
    await runPy('anim_base.py', [path.join(ws(), mainFile(m)), tmpBase, 'auto', tmpJson, at('base.glb')], 120000);
    const r = readJson(tmpJson, {});
    const k = r.scale;
    const same = Math.abs(k - 1) < 0.003 && Math.hypot(...r.shift) < 0.005 * k;
    // Форма другая (модель под этим именем переделали) — это не вопрос метров.
    if (!(r.match < 0.01) || same) { mark(old.turn ?? 0); return; }

    const rig = readJson(at('rig.json'));
    const move = (p) => p.map((v, i) => +(v * k + r.shift[i]).toFixed(6));
    let skin = false;
    if (rig) {
      for (const set of [rig.joints, rig.markers]) for (const id of Object.keys(set || {})) set[id] = move(set[id]);
      if (Number.isFinite(rig.cx)) rig.cx = rig.cx * k + r.shift[0];
      writeJson(at('rig.tmp.json'), rig);
      if (fs.existsSync(at('skin.glb'))) {
        try { await bindTo(d, tmpBase, at('rig.tmp.json'), at('skin.tmp.glb'), at('skin.tmp.json')); skin = true; } catch { /* привяжут заново кнопкой */ }
      }
    }
    // Сдвиг корневых костей в ключах — в метрах от их родителя (у «Armature» поворота нет).
    const roots = new Set((rig?.bones || []).filter((b) => !b.parent).map((b) => b.name));
    const clips = clipFiles(name).map((f) => [f, readJson(f)]).filter(([, c]) => c?.keys);
    for (const [, c] of clips) {
      for (const keys of [c.keys, c.undo?.keys]) {
        for (const [b, list] of Object.entries(keys || {})) {
          for (const key of list) if (key.p) key.p = roots.has(b) ? move(key.p) : key.p.map((v) => +(v * k).toFixed(6));
        }
      }
    }
    // Всё посчитано — теперь копия прежнего и замена.
    const keep = at('before_meters');
    if (!fs.existsSync(keep)) {
      fs.mkdirSync(keep, { recursive: true });
      for (const f of ['base.glb', 'base.json', 'rig.json', 'skin.glb', 'skin.json', 'clips']) if (fs.existsSync(at(f))) fs.cpSync(at(f), path.join(keep, f), { recursive: true });
    }
    fs.renameSync(tmpBase, at('base.glb'));
    if (rig) fs.renameSync(at('rig.tmp.json'), at('rig.json'));
    for (const [f, c] of clips) writeJson(f, c);
    if (skin) { fs.renameSync(at('skin.tmp.glb'), at('skin.glb')); fs.renameSync(at('skin.tmp.json'), at('skin.json')); } else for (const f of ['skin.glb', 'skin.json']) fs.rmSync(at(f), { force: true });
    writeJson(at('base.json'), { turn: r.turn, v: Math.max(3, r.v || 3), scaled: +k.toFixed(4) });
  } finally { clean(); }
}

function clipFiles(name) {
  const d = path.join(dirOf(name), 'clips');
  try { return fs.readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => path.join(d, f)); } catch { return []; }
}

// Привязка Blender'ом: base + rig → skin (сперва во временный файл).
async function bindTo(d, base, rig, skin, report) {
  await runPy('anim_rig.py', [base, rig, skin, report]);
  tidySkin(skin);
}

// Новый файл той же модели (покрасили, открыли проект снова). Основа — заново с
// тем же поворотом; сетка та же — веса костей переносятся со старой привязки
// один в один, другая — привязка считается заново к тому же скелету. Движения
// не трогаются. strict — другая сетка это отказ. Пока всё не посчитано, не
// меняется ничего; commit — положить на место сам файл модели, вместе со всем.
async function renew(name, src, { strict = false, commit = null } = {}) {
  const m = model(name);
  const d = dirOf(name);
  const at = (f) => path.join(d, f);
  let was = readJson(at('base.json'), null);
  if (!was || !fs.existsSync(at('base.glb'))) return null;
  if ((was.v || 1) < 3) { await job(name, 'prepare', () => toMeters(name, m, was)); was = readJson(at('base.json'), was); }
  const bound = fs.existsSync(at('skin.glb')) && fs.existsSync(at('rig.json'));
  return job(name, 'prepare', async () => {
    const tmp = ['base.tmp.glb', 'base.tmp.json', 'skin.tmp.glb', 'skin.tmp.json'].map(at);
    try {
      await runPy('anim_base.py', [src, tmp[0], String(was.turn ?? 0), tmp[1]], 120000);
      const cmp = compare(solid(at('base.glb')), solid(tmp[0]));
      if (strict && !cmp.same) throw new UserError('meshDiffers', { diff: cmp.diff });
      let kept = false;
      if (bound) {
        await bindTo(d, tmp[0], at('rig.json'), tmp[2], tmp[3]);
        kept = cmp.same && carryWeights(tmp[2], solid(at('skin.glb')));
        if (strict && !kept) throw new UserError('meshDiffers', { diff: { weights: 'the old binding could not be carried over' } });
      }
      commit?.();
      fs.renameSync(tmp[0], at('base.glb'));
      fs.renameSync(tmp[1], at('base.json'));
      if (bound) {
        fs.renameSync(tmp[2], at('skin.glb'));
        if (!kept) fs.renameSync(tmp[3], at('skin.json'));       // привязка прежняя — и отчёт о ней прежний
      }
      return { bound, kept };
    } finally { for (const f of tmp) fs.rmSync(f, { force: true }); }
  });
}

// Модель перекрасили (проект 3DPainter открыт снова). Анимации у неё ещё не
// было — делать нечего. Возвращает, пересобрано ли.
export async function repaint(name) {
  return !!(await renew(name, path.join(ws(), mainFile(model(name)))));
}

/**
 * Подменить файл готовой модели новым (GLB) с той же сеткой. Скелет, привязка
 * и движения остаются. Другая сетка — UserError meshDiffers с отчётом, и ничего
 * не меняется. Прежний файл — в runs/replaced/.
 */
export async function replaceFile(name, file) {
  const m = model(name);
  if (agentRunning(name).length || busy.has(name)) throw new UserError('animBusy');
  const main = path.join(ws(), mainFile(m));
  const dst = path.join(ws(), 'out', name, `${name}.glb`);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const keep = path.join(ws(), 'runs', 'replaced', `${name}_${stamp}${path.extname(main)}`);
  const commit = () => {
    fs.mkdirSync(path.dirname(keep), { recursive: true });
    fs.copyFileSync(main, keep);
    fs.copyFileSync(file, dst + '.part');
    fs.renameSync(dst + '.part', dst);
    if (main !== dst && path.dirname(main) === path.dirname(dst)) fs.rmSync(main);   // main.fbx рядом с новым main.glb — уже не она
  };
  const r = await renew(name, file, { strict: true, commit });
  if (!r) {
    // Анимации ещё не было: сверяем сами файлы.
    let old = main;
    if (!/\.glb$/i.test(main)) { old = path.join(os.tmpdir(), `modelist_${process.pid}_${Date.now()}.glb`); await convert(main, old); }
    try {
      const cmp = compare(solid(old), solid(file));
      if (!cmp.same) throw new UserError('meshDiffers', { diff: cmp.diff });
      commit();
    } finally { if (old !== main) fs.rmSync(old, { force: true }); }
  }
  return { name, kept: { skeleton: fs.existsSync(path.join(dirOf(name), 'rig.json')), binding: !!r?.kept, motions: clipFiles(name).length }, previous: rel(keep) };
}

// Скелет и движения из проекта 3DPainter, сохранённого студией (страница
// собрала их из файла, src/painter.js): основа с тем же поворотом, скелет,
// движения, пак, привязка. Свой скелет у модели уже есть — он главнее.
// from — GLB, откуда всё это: веса костей берутся из него же (сетка та же),
// а ключи — в оси костей, как их строит студия.
export async function restore(name, data = {}, from = null) {
  const m = model(name);
  const d = dirOf(name);
  if (fs.existsSync(path.join(d, 'rig.json')) || !data.rig) return false;
  const turn = Number.isInteger(data.turn) ? ((data.turn % 360) + 360) % 360 : 0;
  fs.mkdirSync(d, { recursive: true });
  await job(name, 'prepare', () => runPy('anim_base.py', [path.join(ws(), mainFile(m)), path.join(d, 'base.glb'), String(turn), path.join(d, 'base.json')], 120000));
  saveRig(name, data.rig);
  const clips = Array.isArray(data.clips) ? data.clips : [];
  if (clips.length) {
    const packs = Array.isArray(data.packs) && data.packs.length ? data.packs : [{ id: 'p1', name: 'Pack 1' }];
    savePacks(name, packs);
    for (const c of clips) saveClip(name, c.id, { ...c, pack: packs[0].id });
  }
  await bind(name);
  if (from) {
    const skin = path.join(d, 'skin.glb');
    try {
      if (carryWeights(skin, solid(from, turn))) writeJson(path.join(d, 'skin.json'), { ...readJson(path.join(d, 'skin.json'), {}), method: 'file', details: undefined });
      for (const c of fitClips(clips, from, turn, skin)) saveClip(name, c.id, { ...c, pack: readJson(path.join(d, 'packs.json'), [])[0]?.id });
    } catch (e) { console.error('[anim] веса и движения из файла:', e.message); }   // останется своя привязка
  }
  return true;
}

// Поворот точки glTF (Y вверх) так же, как Blender повернул модель вокруг
// своей вертикали Z на deg градусов (glTF x = Blender x, z = −Blender y).
function rotator(deg) {
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a);
  const sn = Math.sin(a);
  return ([x, y, z]) => [+(x * c + z * sn).toFixed(6), y, +(-x * sn + z * c).toFixed(6)];
}

// Скелет со страницы: точки, суставы, кости. Проверяем только форму.
export function saveRig(name, rig) {
  model(name);
  const joints = rig?.joints && typeof rig.joints === 'object' ? rig.joints : null;
  const okPoint = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);
  const bones = Array.isArray(rig.bones) ? rig.bones : [];
  const names = new Set(bones.map((b) => b?.name));
  if (!joints || !Object.values(joints).every(okPoint) || !bones.length || names.size !== bones.length
    || !bones.every((b) => b && BONE_NAME.test(b.name) && joints[b.head] && joints[b.tail] && (!b.parent || names.has(b.parent)))) {
    throw new UserError('animBadRig');
  }
  const d = dirOf(name);
  writeJson(path.join(d, 'rig.json'), {
    type: rig.type === 'human' ? 'human' : 'custom', cx: Number.isFinite(rig.cx) ? rig.cx : null,
    markers: rig.markers || {}, joints,
    bones: bones.map(({ name: n, parent, head, tail }) => ({ name: n, parent: parent || null, head, tail })),
  });
  // Скелет поменялся — прежняя привязка к нему уже не подходит.
  for (const f of ['skin.glb', 'skin.json']) fs.rmSync(path.join(d, f), { force: true });
  return state(name);
}

export function bind(name) {
  model(name);
  const d = dirOf(name);
  if (!fs.existsSync(path.join(d, 'base.glb')) || !fs.existsSync(path.join(d, 'rig.json'))) throw new UserError('animBadRig');
  return job(name, 'bind', async () => {
    const tmp = path.join(d, 'skin.tmp.glb');
    await bindTo(d, path.join(d, 'base.glb'), path.join(d, 'rig.json'), tmp, path.join(d, 'skin.json'));
    fs.renameSync(tmp, path.join(d, 'skin.glb'));
    return state(name);
  });
}

// Снова к точкам: скелет и привязка — в сторону, основа остаётся.
export function resetRig(name) {
  model(name);
  const d = dirOf(name);
  for (const f of ['rig.json', 'skin.glb', 'skin.json']) fs.rmSync(path.join(d, f), { force: true });
  return state(name);
}

// ── движения и паки ─────────────────────────────────────────────────────────
const okId = (id) => /^[\w-]{1,40}$/.test(id);

// Движение целиком со страницы. Проверяем форму, чтобы кривой файл не сломал
// выгрузку: кадры — целые, повороты — четыре числа.
export function saveClip(name, id, clip) {
  model(name);
  const num = (v) => Number.isFinite(v);
  const okKey = (k) => Number.isInteger(k?.f) && k.f >= 0 && Array.isArray(k.q) && k.q.length === 4 && k.q.every(num)
    && (!k.p || (Array.isArray(k.p) && k.p.length === 3 && k.p.every(num)));
  if (!okId(id) || !clip || typeof clip.name !== 'string' || !Number.isInteger(clip.frames) || clip.frames < 1 || clip.frames > 2000
    || ![12, 24, 25, 30, 60].includes(clip.fps) || typeof clip.keys !== 'object'
    || !Object.entries(clip.keys).every(([b, ks]) => BONE_NAME.test(b) && Array.isArray(ks) && ks.every(okKey))) {
    throw new UserError('animBadClip');
  }
  const out = {
    id, name: clip.name.slice(0, 60), pack: String(clip.pack || '').slice(0, 40), fps: clip.fps, frames: clip.frames,
    loop: !!clip.loop, created: Number(clip.created) || Date.now(), keys: clip.keys,
  };
  if (clip.undo && typeof clip.undo === 'object' && typeof clip.undo.keys === 'object') out.undo = clip.undo;
  writeJson(path.join(dirOf(name), 'clips', id + '.json'), out);
  return out;
}

export function deleteClip(name, id) {
  model(name);
  if (!okId(id)) throw new UserError('animBadClip');
  fs.rmSync(path.join(dirOf(name), 'clips', id + '.json'), { force: true });
  return state(name);
}

export function savePacks(name, packs) {
  model(name);
  if (!Array.isArray(packs) || !packs.every((p) => okId(p?.id) && typeof p.name === 'string')) throw new UserError('animBadClip');
  writeJson(path.join(dirOf(name), 'packs.json'), packs.map((p) => ({ id: p.id, name: p.name.slice(0, 40) })));
  return state(name);
}

// Выгрузка: страница собрала GLB с движениями (из skin.glb) — кладём его в
// anim/<модель>/export/. FBX и .blend из него делает /api/export Blender'ом.
export function saveExport(name, { file, data } = {}) {
  model(name);
  const base = String(file || '').replace(/[^\p{L}\w.-]+/gu, '_').slice(0, 80);
  if (!base || typeof data !== 'string') throw new UserError('animBadClip');
  const abs = path.join(dirOf(name), 'export', base + '.glb');
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, Buffer.from(data, 'base64'));
  return { path: rel(abs) };
}

// Переименовать кость у привязанной модели — везде: скелет, модель с костями
// (имя узла в skin.glb) и ключи всех движений.
export function renameBone(name, { from, to } = {}) {
  model(name);
  const d = dirOf(name);
  const rig = readJson(path.join(d, 'rig.json'));
  to = String(to || '').trim();
  if (!rig || !BONE_NAME.test(to) || !rig.bones.some((b) => b.name === from) || rig.bones.some((b) => b.name === to)) {
    throw new UserError('animBadName');
  }
  for (const b of rig.bones) {
    if (b.name === from) b.name = to;
    if (b.parent === from) b.parent = to;
  }
  writeJson(path.join(d, 'rig.json'), rig);
  const skin = path.join(d, 'skin.glb');
  if (fs.existsSync(skin)) renameInGlb(skin, from, to);
  let files = [];
  try { files = fs.readdirSync(path.join(d, 'clips')).filter((f) => f.endsWith('.json')); } catch { /* движений нет */ }
  for (const f of files) {
    const p = path.join(d, 'clips', f);
    const c = readJson(p);
    if (c?.keys?.[from]) { c.keys[to] = c.keys[from]; delete c.keys[from]; writeJson(p, c); }
  }
  return state(name);
}

// GLB: заголовок 12 байт, кусок JSON (длина, тип, текст с пробелами до
// кратного 4), кусок BIN. Меняем имя узла в JSON, BIN не трогаем.
function renameInGlb(file, from, to) { renameManyInGlb(file, new Map([[from, to]])); }

function renameManyInGlb(file, map) {
  const buf = fs.readFileSync(file);
  const len = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + len).toString('utf8'));
  for (const n of json.nodes || []) if (map.has(n.name)) n.name = map.get(n.name);
  let text = Buffer.from(JSON.stringify(json), 'utf8');
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const rest = buf.subarray(20 + len);
  const out = Buffer.alloc(20 + text.length + rest.length);
  buf.copy(out, 0, 0, 12);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(text.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);      // 'JSON'
  text.copy(out, 20);
  rest.copy(out, 20 + text.length);
  fs.writeFileSync(file + '.tmp', out);
  fs.renameSync(file + '.tmp', file);
}

// ── проверка сетки: не тянется ли она в движениях ───────────────────────────
// После привязки и после каждого движения: какие рёбра и в каком кадре
// вытянулись (anim-pose.mjs, stretch) и уходит ли подошва под пол. Считается
// на лету по нынешним файлам, на диск не пишется.
const checked = new Map();       // файл движения → { sig, r }
export async function check(name) {
  model(name);
  const d = dirOf(name);
  const skin = path.join(d, 'skin.glb');
  if (!fs.existsSync(skin)) return { clips: [] };
  const sig0 = fs.statSync(skin).mtimeMs;
  let mesh = null;
  const out = [];
  for (const f of clipFiles(name)) {
    const c = readJson(f);
    if (!c?.keys || !Object.keys(c.keys).length) continue;
    const sig = `${sig0}|${fs.statSync(f).mtimeMs}`;
    let hit = checked.get(f);
    if (hit?.sig !== sig) {
      mesh ||= skinMesh(skin);
      if (!mesh) break;
      const lows = soleLow(mesh, c);
      const low = lows && Math.min(...lows);
      hit = { sig, r: { stretch: stretch(mesh, c), sole: lows ? { low: +low.toFixed(4), frame: lows.indexOf(low) } : null } };
      checked.set(f, hit);
      await new Promise((r) => setImmediate(r));       // не держим сервер: движений может быть много
    }
    out.push({ id: c.id, name: c.name, ...hit.r });
  }
  return { clips: out };
}

// ── движение по словам: агент ставит ключи ──────────────────────────────────
// Страница присылает скелет «по-человечески» (кости, где начинаются и
// кончаются, пол), покой каждой кости (кватернионы — чтобы перевести ответ в
// ключи) и нынешнее движение в том же виде, что ждёт от агента. Агент
// отвечает поворотами в градусах относительно родителя в осях модели; здесь
// они становятся ключами клипа (local = pw⁻¹ · D · w), прежние ключи — в
// clip.undo, чтобы «Вернуть как было».

const jobs = new Map();          // id → { name, clip, state, reply, error, cost, t0, proc }
const agentBusy = (name) => [...jobs.values()].some((j) => j.name === name && j.state === 'running');

// Кватернионы [x, y, z, w].
const qmul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
const qinv = (a) => [-a[0], -a[1], -a[2], a[3]];
const qaxis = (i, deg) => { const h = (deg * Math.PI) / 360; const q = [0, 0, 0, Math.cos(h)]; q[i] = Math.sin(h); return q; };
// Поворот по осям модели: сперва X, затем Y, затем Z (как Euler 'ZYX' у three.js).
const fromDeg = ([x, y, z]) => qmul(qaxis(2, z), qmul(qaxis(1, y), qaxis(0, x)));
const qrot = (q, v) => qmul(qmul(q, [...v, 0]), qinv(q)).slice(0, 3);

const chatFile = (name, clipId) => path.join(dirOf(name), 'chat', clipId + '.json');
export function chatLog(name, clipId) {
  model(name);
  if (!okId(clipId)) throw new UserError('animBadClip');
  return readJson(chatFile(name, clipId), []);
}
function chatAdd(name, clipId, row) {
  const log = readJson(chatFile(name, clipId), []);
  log.push({ t: Date.now(), ...row });
  writeJson(chatFile(name, clipId), log.slice(-60));
}

// Правила аниматора — отдельным файлом (server/anim-guide.md): их проще дополнять.
const guide = () => { try { return fs.readFileSync(path.join(HERE, 'anim-guide.md'), 'utf8').trim(); } catch { return ''; } };

// Числа позы покоя, которые агенту иначе пришлось бы угадывать: насколько
// разведены руки, есть ли кости пальцев.
function soleRest(mesh, ctx) {
  const list = mesh ? soles(mesh) : [];
  const ankle = ctx.bones.find((x) => x.name === 'LeftFoot');
  if (!list.length || !ankle) return null;
  const y = Math.min(...list.map((i) => mesh.pos[i * 3 + 1]));
  const flat = list.filter((i) => mesh.pos[i * 3 + 1] < y + 0.03 * mesh.span).map((i) => mesh.pos[i * 3 + 2]);
  return { y, under: ankle.head[1] - y, length: Math.max(...flat) - Math.min(...flat) };
}

function restNotes(ctx) {
  const b = (n) => ctx.bones.find((x) => x.name === n);
  const out = [];
  const arm = b('LeftUpperArm');
  if (arm) {
    const deg = Math.round((Math.atan2(arm.tail[0] - arm.head[0], arm.head[1] - arm.tail[1]) * 180) / Math.PI);
    const down = Math.max(0, deg - 8);
    out.push(`В покое плечо отведено от тела на ${deg}° (A-поза). Опустить руки вдоль тела: LeftUpperArm rz ≈ −${down}°, RightUpperArm rz ≈ +${down}° (к этому добавляй мах вперёд-назад по rx).`);
  }
  if (ctx.sole) out.push(`Подошва — это низ ботинка, а не кость: в покое она на y = ${ctx.sole.y.toFixed(3)} м, на ${(ctx.sole.under * 100).toFixed(1)} см ниже голеностопа; длина подошвы от пятки до носка ${ctx.sole.length.toFixed(2)} м. Наклон стопы опускает пятку или носок под пол — компенсируй подъёмом таза или сгибом колена. Ни одна точка подошвы не должна быть ниже пола.`);
  const fingers = ctx.bones.filter((x) => /Fingers|Thumb/.test(x.name)).map((x) => x.name);
  if (fingers.length) out.push(`Кости пальцев: ${fingers.join(', ')}. В покое ладони смотрят к телу: сжать кисть — левые Fingers/Thumb rz < 0, правые rz > 0.`);
  return out.join('\n');
}

// Ключ клипа → градусы для агента (обратно motionToKeys): D = pw · q · w⁻¹,
// углы — X, затем Y, затем Z по осям модели.
const DEG = 180 / Math.PI;
function toDeg(q) {
  const [x, y, z, w] = q;
  const sy = Math.max(-1, Math.min(1, 2 * (w * y - x * z)));
  return Math.abs(sy) > 0.99999
    ? [Math.atan2(-2 * (y * z - w * x), 1 - 2 * (x * x + z * z)) * DEG, Math.asin(sy) * DEG, 0]
    : [Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y)) * DEG, Math.asin(sy) * DEG, Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z)) * DEG];
}
// Поза движения в кадре f — в том же виде, что пишет агент. Кость без ключей — в покое.
function poseDeg(c, ctx, f) {
  const out = {};
  for (const [b, rest] of Object.entries(ctx.rest)) {
    const s = sample(c, b, f);
    if (!s) continue;
    const v = { r: toDeg(qmul(qmul(rest.pw, s.q), qinv(rest.w))).map((x) => +x.toFixed(1)) };
    const root = ctx.bones.find((x) => x.name === b && !x.parent);
    if (root && s.p) v.p = qrot(rest.pw, s.p.map((x, i) => x - rest.p0[i])).map((x) => +x.toFixed(3));
    out[b] = v;
  }
  return out;
}

// Имя движения — без разницы в регистре, пробелах и подчёркиваниях.
const plain = (x) => String(x || '').toLowerCase().replace(/ё/g, 'е').replace(/[\s_«»"'⟲-]+/g, ' ').trim();

// Остальные движения того же пака: чтобы новое начиналось и кончалось ровно
// их позами. Названные в просьбе — целиком (до четырёх), у прочих — первая и
// последняя поза, пока пак небольшой.
function siblings(name, clip) {
  return clipFiles(name).map((f) => readJson(f))
    .filter((c) => c?.keys && c.id !== clip.id && (c.pack || '') === (clip.pack || '') && Object.keys(c.keys).length)
    .sort((a, b) => (a.created || 0) - (b.created || 0));
}
function packNotes(others, ctx, message) {
  if (!others.length) return '';
  const asked = plain(message);
  const named = others.filter((c) => asked.includes(plain(c.name))).sort((a, b) => b.name.length - a.name.length).slice(0, 4);
  const head = (c) => `«${c.name}» — кадры 0…${c.frames}, ${c.fps} к/с, ${c.loop ? 'по кругу' : 'не по кругу'}`;
  const full = (c) => {
    const at = [...new Set(Object.values(c.keys).flatMap((ks) => ks.map((k) => k.f)))].sort((a, b) => a - b).slice(0, 24);
    return `${head(c)}. Ключи: ${JSON.stringify(at.map((f) => ({ f, bones: poseDeg(c, ctx, f) })))}`;
  };
  const brief = (c) => (others.length > 8 ? head(c)
    : `${head(c)}. Кадр 0: ${JSON.stringify(poseDeg(c, ctx, 0))}${c.loop ? '' : `; кадр ${c.frames}: ${JSON.stringify(poseDeg(c, ctx, c.frames))}`}`);
  return `
Другие движения этого пака (в тех же градусах, что и твой ответ):
${others.map((c) => '- ' + (named.includes(c) ? full(c) : brief(c))).join('\n')}

Стык с другим движением. Просят начать с позы другого движения или закончить ею — не переписывай её числа и не рисуй похожую, а сошлись на неё: {"f": 0, "e": "smooth", "from": {"motion": "имя движения", "frame": 40}}. Программа подставит эту позу точно, все кости разом; "bones" в таком ключе не нужны. «Продолжает X» — это последний кадр X; если X по кругу — его кадр 0. В ответе назови, какие движения и кадры ты взял на стыках.
`;
}

function agentPrompt(ctx, clip, message, history, others = []) {
  const f3 = (v) => v.map((x) => +Number(x).toFixed(3));
  const bones = ctx.bones.map((b) => `- ${b.name}${b.parent ? ` (родитель ${b.parent})` : ' (корень)'} — «${b.label}», от ${JSON.stringify(f3(b.head))} до ${JSON.stringify(f3(b.tail))}`).join('\n');
  const now = ctx.motion?.keys?.length ? JSON.stringify(ctx.motion) : 'ключей пока нет — поза покоя';
  const past = history.filter((h) => h.role === 'user').slice(-6).map((h) => `- «${h.text}»`).join('\n');
  return `Ты — аниматор персонажа в программе 3DModelist. Сделай движение по просьбе человека на готовом скелете. Инструменты не вызывай: ответь текстом и одним блоком \`\`\`json.

Оси модели: X — влево от персонажа (+X — его левая сторона), Y — вверх, Z — вперёд (персонаж смотрит на +Z). Единицы — метры. Пол — y = ${Number(ctx.floor || 0).toFixed(3)}.

Скелет (кость, родитель, откуда и куда идёт в покое):
${bones}

Поворот кости r = [rx, ry, rz] — градусы, от позы покоя, относительно родителя (ребёнок движется вместе с родителем, его r — добавка), по осям модели: сперва X, затем Y, затем Z. [0, 0, 0] — поза покоя, как модель стоит сейчас. Правило правой руки:
- rx > 0: кость, что смотрит вверх, наклоняется вперёд; что смотрит вниз — уходит назад. Шаг вперёд бедром — rx < 0; согнуть колено (голень назад) — rx > 0; наклон корпуса вперёд — rx > 0; рука, висящая вниз, вперёд — rx < 0.
- ry > 0: поворот вокруг вертикали влево (перед уходит к +X). Голову или корпус влево — ry > 0.
- rz > 0: конец кости уходит к +X. Левую руку (висит вниз-влево) поднять в сторону — rz > 0; правую — rz < 0.
Сдвиг p = [dx, dy, dz] — метры по осям модели, только у корневой кости: подпрыгнуть — dy > 0, присесть — dy < 0.

Ответ — JSON такого вида:
{"frames": 24, "fps": 30, "loop": true,
 "keys": [{"f": 0, "e": "smooth", "bones": {"Bone1": {"r": [0, 0, 0], "p": [0, 0, 0]}, "Bone2": {"r": [5, 0, 0]}}}]}
- f — кадр от 0 до frames; e — переход к следующему ключу: smooth (плавно), linear (ровно), step (скачком).
- В каждом ключе перечисляй все кости, что участвуют в движении, — иначе кость потянется к ключу из другого кадра. Кость, которой нет ни в одном ключе, стоит в покое.
- loop: true — по кругу (бег, ходьба, стойка): программа сама замкнёт круг от последнего ключа к первому.
- Длина по умолчанию — как у нынешнего движения (${clip.frames} кадров, ${clip.fps} к/с); меняй, если просят или так нужно.
- Движение живое: противоход рук и ног при шаге и беге, перенос веса, лёгкая работа корпуса и головы; ступни не проходят сквозь пол.
- Правка («сделай плавнее», «поправь руку») — меняй только то, о чём просят, остальное оставь как есть, и верни движение целиком.

${restNotes(ctx)}

${guide()}
${packNotes(others, ctx, message)}
Нынешнее движение «${clip.name}» (${clip.frames} кадров, ${clip.fps} к/с, по кругу: ${clip.loop ? 'да' : 'нет'}):
${now}
${past ? `\nРаньше по этому движению просили:\n${past}\n` : ''}
Просьба человека: «${message}»

Перед блоком json в одной-двух фразах, на языке просьбы, скажи, что сделал.`;
}

// Ответ агента → чистое движение: только известные кости, числа, кадры в пределах.
// "from" в ключе — поза другого движения пака: берём её саму, без пересчёта в
// градусы. Нет такого движения — запоминаем в lost и скажем агенту.
function parseMotion(reply, ctx, clip, others = []) {
  const m = [...String(reply || '').matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].pop();
  let j;
  try { j = JSON.parse(m ? m[1] : reply); } catch { return null; }
  if (!j || !Array.isArray(j.keys)) return null;
  const names = new Set(ctx.bones.map((b) => b.name));
  const roots = new Set(ctx.bones.filter((b) => !b.parent).map((b) => b.name));
  const frames = Number.isInteger(j.frames) && j.frames >= 2 && j.frames <= 2000 ? j.frames : clip.frames;
  const num3 = (v) => Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(Number(x))) ? v.map(Number) : null;
  const keys = [];
  const lost = [];
  for (const k of j.keys) {
    const f = Math.round(Number(k?.f));
    if (!Number.isFinite(f) || f < 0 || f > frames) continue;
    let from = null;
    if (k.from && typeof k.from === 'object') {
      const src = others.find((c) => plain(c.name) === plain(k.from.motion));
      const at = Number(k.from.frame);
      if (src && Number.isFinite(at)) from = { clip: src, frame: Math.max(0, Math.min(src.frames, at)) };
      else lost.push(`«${k.from.motion}», кадр ${k.from.frame}`);
    }
    if (!from && (!k.bones || typeof k.bones !== 'object')) continue;
    const bones = {};
    for (const [b, v] of Object.entries(k.bones || {})) {
      if (!names.has(b)) continue;
      const r = num3(v?.r) || [0, 0, 0];
      const pp = roots.has(b) ? num3(v?.p) : null;
      bones[b] = pp ? { r, p: pp } : { r };
    }
    if (from || Object.keys(bones).length) keys.push({ f, e: ['smooth', 'linear', 'step'].includes(k.e) ? k.e : 'smooth', bones, from });
  }
  if (!keys.length) return null;
  return { frames, fps: [24, 30, 60].includes(j.fps) ? j.fps : clip.fps, loop: typeof j.loop === 'boolean' ? j.loop : clip.loop, keys, lost };
}

// Движение агента → ключи клипа: local = pw⁻¹ · D · w; сдвиг корня — в осях родителя.
function motionToKeys(motion, ctx) {
  const keys = {};
  const put = (b, key) => {
    const list = (keys[b] ||= []);
    const old = list.findIndex((x) => x.f === key.f);
    if (old >= 0) list[old] = key; else list.push(key);
  };
  for (const k of [...motion.keys].sort((a, b) => a.f - b.f)) {
    // Поза другого движения — все кости: и те, что там стоят в покое.
    if (k.from) {
      for (const [b, rest] of Object.entries(ctx.rest)) {
        const s = sample(k.from.clip, b, k.from.frame);
        const key = { f: k.f, q: (s?.q || qmul(qinv(rest.pw), rest.w)).map((x) => +x.toFixed(6)), e: k.e };
        if (!ctx.bones.find((x) => x.name === b)?.parent) key.p = (s?.p || rest.p0).map((x) => +x.toFixed(6));
        put(b, key);
      }
    }
    for (const [b, v] of Object.entries(k.bones)) {
      const rest = ctx.rest[b];
      if (!rest) continue;
      const q = qmul(qmul(qinv(rest.pw), fromDeg(v.r)), rest.w).map((x) => +x.toFixed(6));
      const key = { f: k.f, q, e: k.e };
      if (v.p) key.p = rest.p0.map((x, i) => +(x + qrot(qinv(rest.pw), v.p)[i]).toFixed(6));
      else if (k.from) { const was = keys[b]?.find((x) => x.f === k.f); if (was?.p) key.p = was.p; }
      put(b, key);
    }
  }
  return keys;
}

// С чем стыкуется движение: первая и последняя поза — против первой и
// последней каждого движения пака. Совпали (до градуса и 5 мм) — это стык, и
// его подтверждает программа, а не слова агента. near — ближайшее из названных.
function joins(clip, others, ctx) {
  const diff = (f, c, g) => {
    let deg = 0; let bone = null; let m = 0;
    for (const [b, rest] of Object.entries(ctx.rest)) {
      const q0 = qmul(qinv(rest.pw), rest.w);
      const a = sample(clip, b, f); const o = sample(c, b, g);
      const d = qmul(qinv(a?.q || q0), o?.q || q0);
      const ang = 2 * Math.acos(Math.min(1, Math.abs(d[3]) / (Math.hypot(...d) || 1))) * DEG;
      if (ang > deg) { deg = ang; bone = b; }
      const pa = a?.p || rest.p0; const po = o?.p || rest.p0;
      m = Math.max(m, Math.hypot(...pa.map((x, i) => x - po[i])));
    }
    return { deg, bone, m };
  };
  const found = [];
  const all = [];
  for (const f of [0, clip.frames]) {
    for (const c of others) {
      for (const g of c.loop ? [0] : [0, c.frames]) {
        const x = { frame: f, motion: c.name, at: g, ...diff(f, c, g) };
        all.push(x);
        if (x.deg < 1 && x.m < 0.005) found.push({ frame: f, motion: c.name, at: g });
      }
    }
  }
  return { found, all };
}

// Подошва под полом — поднять таз ровно настолько; опорная стопа висит в
// воздухе (несколько кадров подряд на одной небольшой высоте) — опустить.
// Прыжок и шаг не трогаем: там высота меняется. Стыки с другими движениями не
// трогаем: там поза чужая; если она сама под полом, к ней идём плавно.
const FLOOR_EPS = 0.005;
const HANG = { min: 5, step: 0.0015, top: 0.03 };          // кадров подряд, разница соседних, не выше (доля роста)
const RAMP = 4;
export function settleSoles(mesh, clip, ctx, floor, fixed = new Set()) {
  const first = soleLow(mesh, clip);
  const root = ctx.bones.find((b) => !b.parent)?.name;
  const rest = ctx.rest[root];
  if (!first || !rest) return 0;
  const n = clip.frames;
  const lows = first.map((v) => v - floor);
  if (-Math.min(...lows) > 0.06 * mesh.span) return 0;      // глубже — это поза, а не недосмотр: пусть правит агент
  const goal = -FLOOR_EPS / 2;
  // Насколько ниже цели можно: у чужого кадра под полом — его глубина, дальше сходит на нет.
  const slack = lows.map((_, f) => Math.max(0, ...[...fixed].map((x) => Math.max(0, goal - lows[x]) * Math.max(0, 1 - Math.abs(f - x) / RAMP))));
  const move = lows.map((v, f) => (v < -FLOOR_EPS || (v < goal && lows.some((w, g) => Math.abs(g - f) <= 2 && w < -FLOOR_EPS)) ? Math.max(0, goal - slack[f] - v) : 0));
  // Зависшая опора: ровный участок над полом.
  const down = new Array(n + 1).fill(0);
  for (let a = 0; a <= n;) {
    let b = a;
    const air = (f) => lows[f] > FLOOR_EPS && lows[f] < HANG.top * mesh.span;
    while (b < n && air(b) && air(b + 1) && Math.abs(lows[b + 1] - lows[b]) < HANG.step) b++;
    if (air(a) && b - a + 1 >= HANG.min) {
      for (let f = 0; f <= n; f++) {
        const far = f < a ? a - f : f > b ? f - b : 0;
        const near = lows[Math.min(b, Math.max(a, f))];
        down[f] = Math.max(down[f], Math.min(Math.max(0, lows[f]), near * Math.max(0, 1 - far / RAMP)));
      }
    }
    a = b + 1;
  }
  const by = move.map((v, f) => (fixed.has(f) ? 0 : v || -down[f]));
  if (!by.some((v) => Math.abs(v) > 1e-4)) return 0;
  const q0 = qmul(qinv(rest.pw), rest.w);
  const src = { ...clip, keys: { ...clip.keys, [root]: [...(clip.keys[root] || [])] } };
  const own = src.keys[root];
  const build = (at) => [...at].sort((x, y) => x - y).map((f) => {
    const s = sample(src, root, f);
    const shift = qrot(qinv(rest.pw), [0, by[f], 0]);
    return { f, q: (s?.q || q0).map((x) => +x.toFixed(6)), p: (s?.p || rest.p0).map((x, j) => +(x + shift[j]).toFixed(6)), e: 'linear' };
  });
  // Ключи корня — свои и через два кадра, где таз сдвинут; потом добавляем,
  // пока между ключами высота не встанет куда надо. Ключ и так снят с
  // прежнего движения, поэтому плавность между своими ключами сохраняется.
  const last = clip.loop && n > 0 ? n - 1 : n;
  const at = new Set([0, last, ...own.map((k) => k.f)]);
  const touched = by.map((v, f) => v || by[f - 1] || by[f + 1]);
  for (let f = 0; f <= last; f++) if (touched[f] && f % 2 === 0) at.add(f);
  // Вне сдвинутых участков своя кривая: её «плавно» теряется, если ключи редкие.
  own.forEach((k, i) => { const b = own[i + 1]?.f ?? last; if (k.e !== 'linear') for (let f = k.f; f <= b; f += 2) at.add(f); });
  for (let round = 0; round < 5; round++) {
    clip.keys[root] = build(at);
    const now = soleLow(mesh, clip);
    let more = 0;
    for (let f = 0; f <= last; f++) if (!at.has(f) && Math.abs(now[f] - floor - lows[f] - by[f]) > 0.0015) { at.add(f); more++; }
    if (!more) break;
  }
  return by.reduce((m, v) => (Math.abs(v) > Math.abs(m) ? v : m), 0);
}

// Ход агента: движение → лист кадров с трёх сторон и замеры → агент смотрит
// и правит, пока не скажет, что всё хорошо (не больше REVIEWS кругов).
// Каждый круг — тот же разговор (--resume): агент помнит, что делал.
const REVIEWS = 2;
const sheetFrames = (c) => {
  const n = c.frames;
  const at = c.loop ? [0, n / 4, n / 2, (3 * n) / 4] : [0, n / 3, (2 * n) / 3, n];
  return [...new Set(at.map((x) => Math.round(x)))];
};

// Что смотрит агент на листах проверки (server/py/anim_check.py) — по-русски для него.
const LOOK = {
  front: 'спереди', left: 'слева', back: 'сзади', right: 'справа', top: 'сверху', bottom: 'снизу',
  left_armpit: 'левая подмышка', right_armpit: 'правая подмышка', neck: 'шея', belt_front: 'пояс спереди', belt_back: 'пояс сзади', groin: 'пах',
};
const HOLE = 0.05;             // % клетки: на столько больше изнанки, чем в покое, — уже дыра
async function lookAtSeams(skin, clip, frames, cwd, tag) {
  const at = (f) => path.join(cwd, `${f}_${tag}`);
  bakeGlb(skin, clip, at('check') + '.glb');
  await runPy('anim_check.py', [at('check') + '.glb', at('sides') + '.png', at('close') + '.png', at('check') + '.json', frames.join(','), String(clip.fps)], 180000);
  const r = readJson(at('check') + '.json');
  if (!r) return null;
  return {
    frames, sides: r.sides, places: r.places, all: at('sides') + '.png', close: r.places.length ? at('close') + '.png' : null,
    holes: r.cells.filter((c) => c.inside - c.at_rest > HOLE).map((c) => ({ place: c.place, frame: c.frame, backface_percent: c.inside, at_rest_percent: c.at_rest })),
  };
}
// Что агент сам нашёл на листах: блок ```check в его ответе.
function parseCheck(reply) {
  const m = [...String(reply || '').matchAll(/```check\s*([\s\S]*?)```/g)].pop();
  if (!m) return null;
  try {
    const list = JSON.parse(m[1]);
    if (!Array.isArray(list)) return null;
    return list.slice(0, 40).map((x) => ({ place: String(x?.place || '').slice(0, 60), found: String(x?.found || '').slice(0, 300), fixed: x?.fixed === true })).filter((x) => x.place);
  } catch { return null; }
}

async function runMotion({ name, d, clipId, clip, ctx, job, prompt, model, others = [], message = '' }) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'modelist-anim-'));
  const file = path.join(d, 'clips', clipId + '.json');
  let session = null;
  let cost = 0;
  let undoSaved = false;
  const ask = async (text, maxTurns) => {
    const r = await runAnimAgent({ prompt: text, model, cwd, resume: session, maxTurns, onSpawn: (p) => { job.proc = p; } });
    job.proc = null;
    if (r.session) session = r.session;
    if (r.cost) cost += r.cost;
    return r;
  };
  const apply = (motion) => {
    const cur = readJson(file) || clip;
    if (!undoSaved) { cur.undo = { keys: cur.keys, frames: cur.frames, fps: cur.fps, loop: cur.loop }; undoSaved = true; }
    Object.assign(cur, { frames: motion.frames, fps: motion.fps, loop: motion.loop, keys: motionToKeys(motion, ctx) });
    writeJson(file, cur);
    return cur;
  };
  const say = (reply) => String(reply || '').split('```')[0].trim().slice(0, 800);
  try {
    let r = await ask(prompt, 2);
    let seams = null;                          // последняя проверка стыков
    let seamsOf = null;                        // какое именно движение она видела
    const seen = [];
    let motion = r.ok ? parseMotion(r.reply, ctx, clip, others) : null;
    if (!motion) {
      job.state = 'error';
      job.error = r.ok ? { code: 'animAgentJson' } : { code: r.code || 'animAgentFail', params: r.params || { msg: String(r.error || '').slice(0, 300) } };
      chatAdd(name, clipId, { role: 'error', code: job.error.code, params: job.error.params, text: r.ok ? String(r.reply || '').slice(0, 600) : '' });
      return;
    }
    let cur = apply(motion);
    const said = [say(r.reply)];
    // Проверка глазами: без привязанной модели или Blender'а — просто без неё.
    const skin = path.join(d, 'skin.glb');
    const rig = readJson(path.join(d, 'rig.json'));
    const floor = Number(ctx.floor) || 0;
    let mesh = null;
    try { mesh = fs.existsSync(skin) ? skinMesh(skin) : null; } catch { /* без сетки — без её замеров */ }
    const asked = plain(message);
    const named = others.filter((c) => asked.includes(plain(c.name)));
    for (let round = 1; round <= REVIEWS && fs.existsSync(skin) && rig && !job.stopReq; round++) {
      job.phase = 'review';
      const frames = sheetFrames(cur);
      const glb = path.join(cwd, 'motion.glb');
      const png = path.join(cwd, `sheet_${round}.png`);
      try {
        bakeGlb(skin, cur, glb);
        await runPy('anim_sheet.py', [glb, png, frames.join(','), String(cur.fps)], 180000);
      } catch { break; }
      // Стыки одежды: изнанка пурпурным, со всех сторон и крупно. Не вышло — без них.
      try { seams = await lookAtSeams(skin, cur, frames, cwd, round); seamsOf = JSON.stringify(cur.keys); } catch (e) { console.error('[anim] проверка стыков:', e.message); }
      if (job.stopReq) break;
      let checks = [];
      try { checks = poseChecks(skin, cur, rig, floor, mesh, new Set(joins(cur, others, ctx).found.map((x) => x.frame))); } catch { /* замеры — подсказка, не обязаловка */ }
      checks.push(...joinNotes(joins(cur, others, ctx), named, motion.lost));
      r = await ask(reviewPrompt(png, frames, checks, cur, seams), 8);
      if (!r.ok || job.stopReq) break;
      const notes = parseCheck(r.reply);
      if (seams) seen.push({ round, holes: seams.holes, notes });
      const fix = /```(?!check)/.test(String(r.reply || '').replace(/```check[\s\S]*?```/g, '')) ? parseMotion(String(r.reply).replace(/```check[\s\S]*?```/g, ''), ctx, cur, others) : null;
      said.push(say(r.reply));
      if (!fix) break;                       // агент доволен — движение остаётся
      motion = fix;
      cur = apply(fix);
    }
    // Последнее слово — за замером: подошва не ниже пола, стыки — настоящие.
    let lift = 0;
    let join = [];
    try {
      join = joins(cur, others, ctx).found;
      if (mesh) lift = settleSoles(mesh, cur, ctx, floor, new Set(join.map((x) => x.frame)));
      if (lift) writeJson(file, cur);
    } catch { /* движение остаётся как есть */ }
    // Агент правил после последней проверки (или таз подняла программа) — замер
    // стыков повторяем по готовому движению: в ответе должно быть то, что вышло.
    if (seams && seamsOf !== JSON.stringify(cur.keys) && !job.stopReq) {
      try { seams = await lookAtSeams(skin, cur, sheetFrames(cur), cwd, 'final'); } catch { /* останется прежний замер */ }
    }
    if (seams) {
      job.selfCheck = {
        frames: seams.frames, sides: seams.sides, close_ups: seams.places, backfaces: 'magenta', rounds: seen.length,
        found: seen.flatMap((x) => (x.notes || []).map((n) => ({ round: x.round, ...n }))),
        holes_before: seen[0]?.holes || [], holes_left: seams.holes,
      };
    }
    job.cost = load().claude.mode === 'api' ? cost : undefined;   // по подписке — только оценка, не показываем
    job.reply = said.filter(Boolean).join('\n\n').slice(0, 2600);
    job.state = 'done';
    if (join.length) job.joins = join;
    if (lift) job.lift = +(lift * 100).toFixed(1);
    chatAdd(name, clipId, { role: 'agent', text: job.reply, cost: job.cost, joins: job.joins, lift: job.lift, selfCheck: job.selfCheck });
  } finally {
    job.phase = null;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// Стыки — словами для агента: что совпало и чего не хватает до названных движений.
function joinNotes({ found, all }, named, lost = []) {
  const out = found.map((x) => `Стык: кадр ${x.frame} точно совпадает с «${x.motion}», кадр ${x.at}.`);
  for (const c of named) {
    if (found.some((x) => x.motion === c.name)) continue;
    const near = all.filter((x) => x.motion === c.name).sort((a, b) => a.deg - b.deg)[0];
    if (near) out.push(`С движением «${c.name}» из просьбы стыка нет: ближе всего кадр ${near.frame} к его кадру ${near.at}, разница ${Math.round(near.deg)}° (${near.bone}). Нужен стык — поставь ключ с "from".`);
  }
  for (const x of lost) out.push(`"from" не сработал: нет движения ${x}.`);
  return out;
}

function seamsPrompt(seams) {
  if (!seams) return '';
  const names = (list) => list.map((x) => `${x} (${LOOK[x] || x})`).join(', ');
  return `
Стыки одежды — ещё ${seams.close ? 'два листа, открой оба' : 'лист, открой его'}. Строки — те же кадры; изнанка граней закрашена ярко-пурпурным.
- ${seams.all} — столбцы: ${names(seams.sides)}.${seams.close ? `
- ${seams.close} — крупно, столбцы: ${names(seams.places)}.` : ''}
Замер изнанки (доля клетки; в скобках — сколько видно в покое, это свойство самой модели): ${seams.holes.length ? seams.holes.map((h) => `${LOOK[h.place] || h.place}, кадр ${h.frame} — ${h.backface_percent}% (${h.at_rest_percent}%)`).join('; ') : 'нигде не больше, чем в покое'}.
Ищи две беды: пурпурное пятно, которого нет в покое, — слои одежды разошлись; часть вошла в другую — рука в корпус, бедро в сумку, подбородок в воротник. Нашёл — поправь позу до ответа: меньше поворот плеча или бедра, часть движения отдай ключице, груди, тазу. Замысел движения при этом сохрани.
`;
}

function reviewPrompt(png, frames, checks, clip, seams = null) {
  return `Вот твоё движение глазами — лист кадров: ${png}
Открой его инструментом Read. Строки сверху вниз — кадры ${frames.join(', ')} из ${clip.frames}; столбцы слева направо — спереди, сбоку (правый бок персонажа, он смотрит вправо), сзади. Серая плоскость — пол.

Замеры позы по всем кадрам:
${checks.length ? checks.map((x) => '- ' + x).join('\n') : '- нет'}
${seamsPrompt(seams)}
Проверь движение по своему списку правил — особенно вид спереди и сзади: руки вдоль тела, а не разведены; ноги под тазом, не в раскорячку; стопы на полу; суставы гнутся в своих пределах; противоход рук и ног.
- Всё хорошо — ответь одной-двумя фразами, что проверил, без блока json.
- Есть что поправить — исправь и верни движение целиком тем же блоком \`\`\`json, а перед ним одной-двумя фразами скажи, что поправил.${seams ? `
- В самом конце, в любом случае, — блок \`\`\`check: что посмотрел крупно и что нашёл, по строке на место, честно (не устранил — fixed: false):
\`\`\`check
[${seams.places.map((p) => `{"place": "${p}", "found": "чисто", "fixed": false}`).join(', ')}]
\`\`\`` : ''}`;
}

export function agentStart(name, body = {}) {
  model(name);
  const d = dirOf(name);
  const clipId = String(body.clip || '');
  const clip = okId(clipId) ? readJson(path.join(d, 'clips', clipId + '.json')) : null;
  const message = String(body.message || '').trim().slice(0, 8000);
  const ctx = body.context;
  if (!clip || !message || !ctx || !Array.isArray(ctx.bones) || typeof ctx.rest !== 'object') throw new UserError('animBadClip');
  if (agentBusy(name)) throw new UserError('animAgentBusy');
  const history = readJson(chatFile(name, clipId), []);
  chatAdd(name, clipId, { role: 'user', text: message });
  const id = 'a' + Date.now().toString(36);
  const job = { id, name, clip: clipId, state: 'running', t0: Date.now() };
  jobs.set(id, job);
  const modelName = /^[\w.:-]{1,80}$/.test(body.model || '') ? body.model : 'opus';
  const others = siblings(name, clip);
  const skin = path.join(d, 'skin.glb');
  try { if (fs.existsSync(skin)) ctx.sole = soleRest(skinMesh(skin), ctx); } catch { /* без замера подошвы */ }
  runMotion({ name, d, clipId, clip, ctx, job, prompt: agentPrompt(ctx, clip, message, history, others), model: modelName, others, message })
    .catch((e) => { job.state = 'error'; job.error = { code: 'animAgentFail', params: { msg: String(e.message || e).slice(0, 300) } }; chatAdd(name, clipId, { role: 'error', code: job.error.code, params: job.error.params }); });
  return { job: id };
}

export function agentJob(name, id) {
  const j = jobs.get(id);
  if (!j || j.name !== name) throw new UserError('animBadClip');
  return { id: j.id, clip: j.clip, state: j.state, phase: j.phase || null, reply: j.reply, error: j.error, cost: j.cost, joins: j.joins, lift: j.lift, selfCheck: j.selfCheck, t0: j.t0, age: Date.now() - j.t0 };
}

// Что сейчас делает агент по этой модели (страницу могли закрыть и открыть).
export function agentRunning(name) {
  return [...jobs.values()].filter((j) => j.name === name && j.state === 'running').map((j) => agentJob(name, j.id));
}

// Агенты движений по всем моделям сразу — «один агент на приложение» для MCP.
export function agentsRunning() {
  return [...jobs.values()].filter((j) => j.state === 'running').map((j) => ({ model: j.name, clip: j.clip, job: j.id, seconds: Math.round((Date.now() - j.t0) / 1000), phase: j.phase || 'working' }));
}

export function agentStop(name, id) {
  const j = jobs.get(id);
  if (!j || j.name !== name) throw new UserError('animBadClip');
  j.stopReq = true;                     // круг проверки дальше не идёт
  if (j.proc) { try { process.kill(-j.proc.pid, 'SIGTERM'); } catch { /* уже вышел */ } }
  return agentJob(name, id);
}
