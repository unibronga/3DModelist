// Тест команд Claude для «Анимаций» и формы генератора: скелет по точкам →
// привязка → движение по задаче → кадр → выгрузка, без мыши. Нужны настоящий
// Blender и готовая модель-человек: её папки (out, anim, refs) копируются во
// временную рабочую папку, сама модель не меняется. Агент — подставной.
//
//   node tests/mcp-anim.mjs <рабочая папка> <модель> '<точки, JSON>' [путь к .app]
//   точки: {"chin":[x,y],"wrist":[x,y],"elbow":[x,y],"knee":[x,y],"groin":[x,y]} — метры, вид спереди
//
// KEEP=<папка> — снимки и выгруженные файлы остаются там.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readGlb, skinMesh, soleLow } from '../server/anim-pose.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [SRC, MODEL, POINTS_JSON, APP] = process.argv.slice(2);
if (!SRC || !MODEL || !POINTS_JSON) { console.log('node tests/mcp-anim.mjs <рабочая папка> <модель> <точки JSON> [.app]'); process.exit(2); }
const POINTS = JSON.parse(POINTS_JSON);
const PORT = Number(process.env.MCP_PORT) || 5392;
const TOKEN = 'anim'.repeat(10);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'modelist-anim-test-'));
const UD = path.join(tmp, 'userdata');
const WS = path.join(tmp, 'workspace');
const GAME = path.join(tmp, 'game');
const KEEP = process.env.KEEP || null;
if (KEEP) fs.mkdirSync(KEEP, { recursive: true });

let pass = 0;
let failed = 0;
const ok = (cond, what, extra) => {
  if (cond) { pass++; console.log('  ✔', what); } else { failed++; console.log('  ✘', what, extra !== undefined ? '→ ' + JSON.stringify(extra).slice(0, 600) : ''); }
};

fs.mkdirSync(UD, { recursive: true });
fs.mkdirSync(GAME, { recursive: true });
const { prepare } = await import(path.join(ROOT, 'server', 'workspace.mjs'));
prepare(WS);
for (const d of ['out', 'anim', 'refs']) if (fs.existsSync(path.join(SRC, d, MODEL))) fs.cpSync(path.join(SRC, d, MODEL), path.join(WS, d, MODEL), { recursive: true });
fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
  workspace: WS, onboarded: true, ui: { lang: 'ru', theme: 'dark', scale: 1 },
  claude: { mode: 'subscription', bin: path.join(ROOT, 'tests', 'fake-claude.mjs'), configDir: '' },
  fal: { key: 'test-key-not-real' },
  blender: { bin: process.env.BLENDER || '/Applications/Blender.app/Contents/MacOS/Blender', port: PORT + 4500 },
}));
fs.writeFileSync(path.join(UD, 'mcp.json'), JSON.stringify({ enabled: true, port: PORT, token: TOKEN, folders: [GAME] }));

const exe = APP ? path.join(APP, 'Contents', 'MacOS', path.basename(APP, '.app')) : path.join(ROOT, 'node_modules', '.bin', 'electron');
const app = spawn(exe, APP ? [] : ['.'], { cwd: ROOT, env: { ...process.env, MODELIST_USER_DATA: UD, MODELIST_HEADLESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
app.stdout.on('data', (c) => { log += c; });
app.stderr.on('data', (c) => { log += c; });
const done = async (code) => {
  if (code) console.log('\n— лог приложения —\n' + log.split('\n').slice(-30).join('\n'));
  const gone = new Promise((r) => app.once('exit', r));
  app.kill();
  await Promise.race([gone, new Promise((r) => setTimeout(r, 8000))]);
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) { console.log('временная папка осталась:', tmp, e.code); }
  process.exit(code);
};
setTimeout(() => { console.log('✘ тест не уложился в 6 минут'); done(1); }, 360000);

let rid = 0;
async function call(name, args = {}) {
  const r = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await r.json();
  if (body.error) return { isError: true, data: body.error.message };
  const res = body.result;
  const txt = res.content.find((c) => c.type === 'text')?.text;
  const img = res.content.find((c) => c.type === 'image')?.data;
  if (img && KEEP) fs.writeFileSync(path.join(KEEP, `${String(rid).padStart(2, '0')}_${name}.png`), Buffer.from(img, 'base64'));
  let data = txt;
  try { data = JSON.parse(txt); } catch { /* текст ошибки */ }
  return { isError: !!res.isError, data, img };
}
for (let i = 0; i < 80; i++) {
  const s = await call('get_state').catch(() => null);
  if (s?.data?.app_version) break;
  await new Promise((r) => setTimeout(r, 500));
}

// Размер и клипы выгруженного GLB.
function facts(file) {
  const { json } = readGlb(file);
  const m = skinMesh(file);
  return {
    height: m.hi[1] - m.lo[1], floor: m.lo[1], bones: json.skins[0].joints.length,
    scaled: json.nodes.filter((n) => n.scale && n.scale.some((v) => Math.abs(v - 1) > 1e-6)).length,
    clips: (json.animations || []).map((a) => ({ name: a.name, seconds: Math.max(...a.samplers.map((s) => json.accessors[s.input].max[0])) })),
  };
}

try {
  console.log('Готовая модель');
  let r = await call('open_animation', { model: MODEL });
  ok(!r.isError, 'open_animation', r.data);
  const before = r.data;
  const had = (before.motion_list || []).map((x) => ({ name: x.name, seconds: x.seconds, loop: x.loop }));
  console.log(`    ${before.stage}, костей ${before.bones}, рост ${before.height_m}, движений ${had.length}`);
  // Привязка до 0.10 могла тянуть сетку — тогда предупреждение и должно быть.
  if ((before.bind_report?.v || 1) < 2) console.log(`    привязка прежней версии, предупреждений: ${(before.stretch_warnings || []).length}`);
  else ok((before.stretch_warnings || []).length === 0, 'сетка не тянется в прежних движениях', before.stretch_warnings);

  console.log('Скелет');
  if (before.bones) { r = await call('build_skeleton', { points: POINTS }); ok(r.isError && /replace/.test(r.data), 'поверх старого без replace — отказ', r.data); }
  r = await call('build_skeleton', { points: { ...POINTS, chin: [5, 5] }, replace: true });
  ok(r.isError && /outside/.test(r.data), 'точка мимо модели — отказ', r.data);
  r = await call('get_state');
  ok(r.data.animation?.bones === before.bones, 'после отказа прежний скелет цел', r.data.animation);
  r = await call('build_skeleton', { points: POINTS, replace: true });
  ok(!r.isError && r.data.bones === 25, 'build_skeleton: 25 костей', r.data);
  const shifted = r.data.warning;
  ok(['LeftFingers', 'RightFingers', 'LeftThumb', 'RightThumb'].every((b) => r.data.bone_names?.includes(b)), 'пальцы на обеих кистях');
  r = await call('ask_animator', { motion: had[0]?.name || 'x', text: 'x' });
  ok(r.isError && /bound/.test(r.data), 'агент без привязки — отказ', r.data);
  r = await call('bind_skeleton');
  ok(!r.isError && r.data.bound && r.data.bones === 25, 'bind_skeleton', r.data);
  // Скелет был выправлен руками — движения записаны под него, их позы теперь другие.
  if (shifted) console.log(`    скелет сдвинут, предупреждение есть; тянется в движениях: ${(r.data.stretch_warnings || []).length}`);
  else ok((r.data.stretch_warnings || []).length === 0, 'после привязки сетка не тянется', r.data.stretch_warnings);
  r = await call('bend_check', { view: 'q34' });
  ok(!!r.img, 'bend_check: кадр');

  // Те же точки на левой стороне ↔ правой: скелет должен быть тем же.
  const flip = Object.fromEntries(Object.entries(POINTS).map(([k, p]) => [k, ['chin', 'groin'].includes(k) ? p : [-p[0], ...p.slice(1)]]));
  r = await call('build_skeleton', { points: flip, replace: true });
  ok(!r.isError && r.data.bones === 25, 'точки с другой стороны: 25 костей', r.data);
  r = await call('screenshot_viewport', { view: 'front' });
  ok(!!r.img, 'снимок спереди для точек-пикселей');
  r = await call('build_skeleton', { points: POINTS, replace: true });
  r = await call('bind_skeleton');
  ok(!r.isError && r.data.bones === 25, 'привязка снова', r.data);

  console.log('Движение');
  r = await call('create_motion', { name: 'тест_присед', frames: 24, fps: 30, loop: false });
  ok(!r.isError && r.data.frames === 24, 'create_motion', r.data);
  r = await call('create_motion', { name: 'тест_присед' });
  ok(r.isError, 'то же имя — отказ', r.data);
  const src = (await call('list_motions')).data.motions.find((x) => x.keys && x.name !== 'тест_присед');
  const from = src ? { name: src.name, f: src.loop ? 0 : src.frames } : null;
  r = await call('ask_animator', { motion: 'тест_присед', text: from ? `Присесть, начни с «${from.name}» кадр ${from.f}` : 'Присесть' });
  ok(!r.isError && r.data.started, 'ask_animator', r.data);
  r = await call('ask_animator', { motion: 'тест_присед', text: 'ещё' });
  ok(r.isError, 'второй агент сразу — отказ', r.data);
  r = await call('get_state');
  ok(r.data.animation?.agent?.busy === true, 'get_state: агент занят', r.data.animation);
  for (let i = 0; i < 6; i++) { r = await call('wait_for_animator', { timeout_s: 60 }); if (r.isError || r.data.finished) break; }
  ok(r.data.finished && r.data.ok, 'wait_for_animator', r.data);
  if (from) ok(r.data.joins?.some((j) => j.frame === 0 && j.same_pose_as === from.name && j.at_frame === from.f), 'стык с названным движением — точный', r.data.joins);
  ok(r.data.hips_moved_cm > 0, 'таз поднят из-под пола', r.data.hips_moved_cm);
  {
    const c = r.data.self_check;
    ok(c && c.sides?.length === 6 && ['left_armpit', 'right_armpit', 'neck', 'belt_front', 'groin'].every((x) => c.close_ups?.includes(x)), 'self_check: шесть сторон и крупные места', c);
    ok(c?.found?.some((x) => x.place === 'left_armpit') && Array.isArray(c?.holes_left), 'self_check: что нашёл агент и замер изнанки', c);
  }
  // Кадр стыка — чужая поза: её пол зависит от того движения.
  const clip = fs.readdirSync(path.join(WS, 'anim', MODEL, 'clips')).map((f) => JSON.parse(fs.readFileSync(path.join(WS, 'anim', MODEL, 'clips', f), 'utf8'))).find((c) => c.name === 'тест_присед');
  const lows = soleLow(skinMesh(path.join(WS, 'anim', MODEL, 'skin.glb')), clip);
  // Чужая поза под полом — переход от неё до первого своего ключа тоже ниже.
  ok(Math.min(...lows.slice(!from ? 0 : lows[0] < -0.005 ? 10 : 1)) >= -0.0051, 'подошва не ниже −5 мм', lows.map((v) => +v.toFixed(4)));
  r = await call('get_motion_messages', { motion: 'тест_присед' });
  ok(r.data.messages?.length === 2, 'get_motion_messages', r.data);
  r = await call('screenshot_motion', { motion: 'тест_присед', frame: 12, view: 'q34' });
  ok(!!r.img, 'screenshot_motion');
  r = await call('screenshot_motion', { motion: 'тест_присед', frame: 999 });
  ok(r.isError, 'кадр за концом — отказ', r.data);
  r = await call('motion_sheet', { motion: 'тест_присед' });
  ok(!!r.img, 'motion_sheet');
  for (const m of had) if (KEEP) await call('motion_sheet', { motion: m.name });

  await call('create_motion', { name: 'тест_стоп' });
  await call('ask_animator', { text: 'подумай подольше' });
  r = await call('stop_animator');
  ok(r.data.stopped === true, 'stop_animator', r.data);
  r = await call('delete_motion', { motion: 'тест_стоп' });
  ok(r.isError, 'удаление без confirm — отказ', r.data);
  r = await call('delete_motion', { motion: 'тест_стоп', confirm: true });
  ok(!r.isError && !r.data.motions_left.includes('тест_стоп'), 'delete_motion', r.data);

  console.log('Выгрузка');
  r = await call('export_animation', { folder: '/usr/local/nope' });
  ok(r.isError && /Not allowed/.test(r.data), 'вне разрешённых папок — отказ', r.data);
  const dir = path.join(GAME, 'assets');
  r = await call('export_animation', { folder: dir, file_name: `${MODEL}.glb` });
  ok(!r.isError && fs.existsSync(path.join(dir, `${MODEL}.glb`)), 'export_animation GLB', r.data);
  const glb = facts(path.join(dir, `${MODEL}.glb`));
  console.log('    ' + JSON.stringify(glb));
  ok(Math.abs(glb.height - before.height_m) < 0.005 && Math.abs(glb.floor) < 0.002, 'рост в метрах, стоит на полу', glb);
  ok(glb.bones === 25 && glb.scaled === 0, '25 костей, масштаба на узлах нет', glb);
  ok(had.every((m) => glb.clips.some((c) => c.name === m.name.trim().replace(/\s+/g, '_') + (m.loop ? '-loop' : '') && Math.abs(c.seconds - m.seconds) < 0.02)), 'прежние клипы: те же имена и длины', { had, clips: glb.clips });
  r = await call('export_animation', { folder: dir, file_name: `${MODEL}.glb` });
  ok(r.isError && /exists/.test(r.data), 'повторно без overwrite — отказ', r.data);
  for (const format of ['fbx', 'blend']) {
    r = await call('export_animation', { folder: dir, format, file_name: `${MODEL}.${format}` });
    ok(!r.isError && fs.existsSync(path.join(dir, `${MODEL}.${format}`)), `export_animation ${format}`, r.data);
  }
  r = await call('save_to_painter', { folder: dir });
  if (fs.existsSync(path.join(WS, 'out', MODEL, `${MODEL}.3dpaint`))) ok(!r.isError && fs.existsSync(r.data.saved), 'save_to_painter', r.data);
  else ok(r.isError && /3DPainter/.test(r.data), 'save_to_painter: модель не из 3DPainter — понятный отказ', r.data);
  if (KEEP) fs.cpSync(dir, path.join(KEEP, 'assets'), { recursive: true });

  console.log('Форма генератора');
  await call('new_task', { name: 'тест_генератор' });
  fs.writeFileSync(path.join(GAME, 'ref.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  await call('add_references', { paths: [path.join(GAME, 'ref.png')] });
  r = await call('fill_task_form', { route: 'generator', generator: 'Tripo P2', with_texture: true, detail: 7000, height_m: 1.8, brief: 'наёмник, рыжая борода, 1,8 м' });
  const g = r.data.generator || {};
  ok(r.data.route === 'generator' && g.name === 'Tripo P2' && g.with_texture === true && g.detail === 7000 && g.height_m === 1.8, 'fill_task_form: генератор целиком', r.data);
  ok(g.price_usd > 0 && /owner/.test(r.data.paid_button), `цена ${g.price_usd} $, кнопка — за владельцем`, r.data);
  ok(r.data.brief === 'наёмник, рыжая борода, 1,8 м' && r.data.name === 'тест_генератор', 'текст задания дошёл целиком', r.data);
  await call('screenshot_window');
  r = await call('start_task');
  ok(r.isError && /owner/.test(r.data), 'start_task с генератором — отказ', r.data);
  r = await call('fill_task_form', { generator: 'Hunyuan 3.1 Rapid', detail: 5000 });
  ok(r.isError && /no detail/.test(r.data), 'детальность там, где её нет, — отказ', r.data);
  r = await call('fill_task_form', { route: 'script' });
  ok(r.data.route === 'script' && !r.data.generator, 'назад к сборке скриптом', r.data);
} catch (e) { failed++; console.log('  ✘ сбой теста:', e.stack); }
console.log(`\n${failed ? '✘' : '✔'} пройдено ${pass}, не прошло ${failed}`);
await done(failed ? 1 : 0);
