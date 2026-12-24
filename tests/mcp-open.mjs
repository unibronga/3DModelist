// Тест команд Claude: открыть модель и проект 3DPainter по пути, подменить
// файл той же сеткой, снять движение снизу, крупно и с изнанкой, сохранить
// обратно в тот же проект. Нужны настоящий Blender, готовая привязанная
// модель с движением и проект .3dpaint той же сетки; всё копируется во
// временную папку, сами файлы не меняются.
//
//   node tests/mcp-open.mjs <рабочая папка> <модель> <проект.3dpaint> [путь к .app]
//
// KEEP=<папка> — снимки остаются там.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readGlb, skinMesh, deform } from '../server/anim-pose.mjs';
import { solid, compare } from '../server/mesh-match.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [SRC, MODEL, PAINT, APP] = process.argv.slice(2);
if (!SRC || !MODEL || !PAINT) { console.log('node tests/mcp-open.mjs <рабочая папка> <модель> <проект.3dpaint> [.app]'); process.exit(2); }
const PORT = Number(process.env.MCP_PORT) || 5393;
const TOKEN = 'open'.repeat(10);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modelist-open-test-')));
const [UD, WS, GAME, OUTSIDE, TRASH] = ['userdata', 'workspace', 'game', 'outside', 'trash'].map((x) => path.join(tmp, x));
const KEEP = process.env.KEEP || null;
for (const d of [UD, GAME, OUTSIDE, TRASH, ...(KEEP ? [KEEP] : [])]) fs.mkdirSync(d, { recursive: true });

let pass = 0, failed = 0;
const ok = (cond, what, extra) => {
  if (cond) { pass++; console.log('  ✔', what); } else { failed++; console.log('  ✘', what, extra !== undefined ? '→ ' + JSON.stringify(extra).slice(0, 700) : ''); }
};

const { prepare } = await import(path.join(ROOT, 'server', 'workspace.mjs'));
prepare(WS);
for (const d of ['out', 'anim']) fs.cpSync(path.join(SRC, d, MODEL), path.join(WS, d, MODEL), { recursive: true });
fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
  workspace: WS, onboarded: true, ui: { lang: 'ru', theme: 'dark', scale: 1 },
  claude: { mode: 'subscription', bin: path.join(ROOT, 'tests', 'fake-claude.mjs'), configDir: '' },
  blender: { bin: process.env.BLENDER || '/Applications/Blender.app/Contents/MacOS/Blender', port: PORT + 4500 },
}));
fs.writeFileSync(path.join(UD, 'mcp.json'), JSON.stringify({ enabled: true, port: PORT, token: TOKEN, folders: [GAME] }));
const project = path.join(GAME, 'hero.3dpaint');
fs.copyFileSync(PAINT, project);
const plain = path.join(GAME, 'prop.glb');
fs.copyFileSync(path.join(WS, 'out', MODEL, `${MODEL}.glb`), plain);
fs.copyFileSync(plain, path.join(OUTSIDE, 'prop.glb'));

const exe = APP ? path.join(APP, 'Contents', 'MacOS', path.basename(APP, '.app')) : path.join(ROOT, 'node_modules', '.bin', 'electron');
const app = spawn(exe, APP ? [] : ['.'], { cwd: ROOT, env: { ...process.env, MODELIST_USER_DATA: UD, MODELIST_HEADLESS: '1', MODELIST_TRASH: TRASH }, stdio: ['ignore', 'pipe', 'pipe'] });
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
setTimeout(() => { console.log('✘ тест не уложился в 8 минут'); done(1); }, 480000);

let rid = 0;
async function call(name, args = {}) {
  const r = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method: 'tools/call', params: { name, arguments: args } }),
  });
  const res = (await r.json()).result;
  const txt = res.content.find((c) => c.type === 'text')?.text;
  const img = res.content.find((c) => c.type === 'image')?.data;
  const png = img ? Buffer.from(img, 'base64') : null;
  if (png && KEEP) fs.writeFileSync(path.join(KEEP, `${String(rid).padStart(2, '0')}_${name}.png`), png);
  let data = txt;
  try { data = JSON.parse(txt); } catch { /* текст ошибки */ }
  return { isError: !!res.isError, data, png, size: png ? [png.readUInt32BE(16), png.readUInt32BE(20)] : null };
}
for (let i = 0; i < 80; i++) {
  if ((await call('get_state').catch(() => null))?.data?.app_version) break;
  await new Promise((r) => setTimeout(r, 500));
}
// Всё, что есть у модели, — одной строкой: «ничего не изменилось» проверяем по ней.
const print = (name) => ['out', 'anim'].flatMap((d) => fs.readdirSync(path.join(WS, d, name), { recursive: true }).map((f) => path.join(d, name, String(f))))
  .filter((f) => fs.statSync(path.join(WS, f)).isFile()).sort().map((f) => f + ':' + fs.readFileSync(path.join(WS, f)).toString('base64').length + ':' + Buffer.from(fs.readFileSync(path.join(WS, f))).reduce((a, b) => (a * 31 + b) >>> 0, 7)).join('\n');
// Наибольшая разница двух привязанных моделей в движениях, метры: угол к углу.
function apart(fileA, clipA, fileB, clipB) {
  const [a, b] = [skinMesh(fileA), skinMesh(fileB)];
  const [sa, sb] = [solid(fileA), solid(fileB)];
  const { map, same, diff } = compare(sa, sb);
  if (!same) return { diff };
  const all = (m) => Array.from({ length: m.count }, (_, i) => i);
  let worst = 0;
  for (let f = 0; f <= clipA.frames; f += 4) {
    const P = deform(a, clipA, f, all(a)), Q = deform(b, clipB, f, all(b));
    for (let i = 0; i < map.length; i++) {
      const x = a.tris[map[i]], y = b.tris[i];
      worst = Math.max(worst, Math.hypot(P[x * 3] - Q[y * 3], P[x * 3 + 1] - Q[y * 3 + 1], P[x * 3 + 2] - Q[y * 3 + 2]));
    }
  }
  return worst;
}
const clipsOf = (name) => { const d = path.join(WS, 'anim', name, 'clips'); return fs.readdirSync(d).map((f) => JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'))); };
const skinOf = (name) => path.join(WS, 'anim', name, 'skin.glb');

try {
  let r = await call('open_animation', { model: MODEL });
  ok(!r.isError && r.data.bound && r.data.motion_list.length, 'модель привязана, движение есть', r.data);
  const motion = r.data.motion_list[0].name;
  ok(r.data.has_texture === false, 'без покраски: has_texture false', r.data.has_texture);
  const clip = clipsOf(MODEL)[0];
  const oldSkin = path.join(tmp, 'old_skin.glb');
  fs.copyFileSync(skinOf(MODEL), oldSkin);

  console.log('Подмена файла');
  const was = print(MODEL);
  const other = path.join(GAME, 'other.glb');
  {
    // Другая сетка: одна вершина сдвинута на сантиметр.
    const buf = fs.readFileSync(plain);
    const { json, bin } = readGlb(plain);
    const acc = json.accessors[json.meshes[0].primitives[0].attributes.POSITION];
    const at = buf.indexOf(bin.subarray(0, 64)) + (json.bufferViews[acc.bufferView].byteOffset || 0) + (acc.byteOffset || 0);
    buf.writeFloatLE(buf.readFloatLE(at) + 0.01, at);
    fs.writeFileSync(other, buf);
  }
  r = await call('replace_model_file', { model: MODEL, path: other });
  ok(r.isError && /different mesh/.test(r.data) && /moved_points/.test(r.data), 'другая сетка — отказ с отчётом', r.data);
  if (r.isError) console.log('    ' + r.data.slice(0, 220));
  ok(print(MODEL) === was, 'после отказа ничего не изменилось');
  r = await call('replace_model_file', { model: MODEL, path: path.join(OUTSIDE, 'prop.glb') });
  ok(r.isError && /Not allowed/.test(r.data), 'папка не разрешена — отказ', r.data);
  r = await call('replace_model_file', { model: MODEL, path: project });
  ok(!r.isError && r.data.has_texture === true && r.data.bound && r.data.kept?.binding && r.data.motion_list.some((x) => x.name === motion), 'проект той же сетки: покрашена, скелет и движение на месте', r.data);
  const d1 = apart(oldSkin, clip, skinOf(MODEL), clipsOf(MODEL)[0]);
  ok(d1 < 1e-4, `движение то же до 0,1 мм (${(d1 * 1000).toFixed?.(3)} мм)`, d1);

  console.log('Кадры');
  r = await call('screenshot_motion', { motion, frame: 12, view: 'bottom', width: 1600, height: 1200 });
  ok(!r.isError && r.size?.join() === '1600,1200' && r.data.mode === 'material', 'снизу, 1600×1200, с покраской', r.data);
  r = await call('screenshot_motion', { motion, frame: 12, view: 'front', focus: { bone: 'LeftUpperArm' }, width: 1200, height: 1200 });
  ok(!r.isError && !!r.png, 'подмышка крупно', r.data);
  r = await call('screenshot_motion', { motion, frame: 12, orbit: { yaw: 40, pitch: -30 }, focus: { bone: 'LeftUpperArm' }, backfaces: 'magenta' });
  ok(!r.isError && !!r.png, 'снизу-сбоку, изнанка', r.data);
  r = await call('screenshot_motion', { motion, frame: 0, view: 'bottom', backfaces: 'magenta' });
  ok(!r.isError && !!r.png, 'снизу, изнанка', r.data);
  for (const mode of ['clay', 'wire']) { r = await call('screenshot_motion', { motion, frame: 12, view: 'q34', mode }); ok(!r.isError && r.data.mode === mode, `режим ${mode}`, r.data); }
  r = await call('screenshot_motion', { motion, frame: 12, focus: { box: { min: [-0.3, 0.7, -0.2], max: [0.3, 1.1, 0.3] }, margin: 0.05 }, view: 'left' });
  ok(!r.isError && !!r.png, 'коробка в метрах: пояс', r.data);
  for (const [bad, why] of [[{ width: 4000 }, /2048/], [{ focus: { bone: 'Нет' } }, /No bone/], [{ view: 'front', orbit: { yaw: 1 } }, /not both/], [{ mode: 'x' }, /mode/]]) {
    r = await call('screenshot_motion', { motion, ...bad });
    ok(r.isError && why.test(r.data), `отказ: ${JSON.stringify(bad)}`, r.data);
  }
  const all = Array.from({ length: 24 }, (_, i) => Math.round((i * clip.frames) / 24));
  r = await call('motion_sheet', { motion, frames: all, views: ['front', 'right', 'back', 'left', 'top', 'bottom'], backfaces: 'magenta' });
  ok(!r.isError && r.size[0] <= 2048 && r.size[1] <= 2048, `лист 24 кадра × 6 видов ${r.size}`, r.data);
  r = await call('motion_sheet', { motion });
  ok(!r.isError, `лист по умолчанию ${r.size}`, r.data);
  r = await call('bend_check', { view: 'left', width: 1200, height: 1200 });
  ok(!r.isError && r.data.mode === 'material', 'проба сгибом с покраской', r.data);
  r = await call('screenshot_viewport', { view: 'bottom' });
  ok(!r.isError && r.data.mode === 'material', 'снимок окна снизу', r.data);
  await call('screenshot_window');

  console.log('Проект 3DPainter');
  r = await call('open_from_painter', { path: project });
  ok(!r.isError && r.data.model === MODEL && r.data.has_texture, 'проект уже связан с моделью — открылась она', r.data);
  const fresh = path.join(GAME, `${MODEL}.3dpaint`);
  fs.copyFileSync(PAINT, fresh);
  r = await call('open_from_painter', { path: fresh, name: MODEL });
  ok(r.isError && /already exists/.test(r.data), 'имя занято — отказ', r.data);
  r = await call('open_from_painter', { path: fresh });
  const second = r.data?.model;
  ok(!r.isError && second && second !== MODEL && r.data.has_texture && r.data.note, `имя файла занято — открылась как ${second}`, r.data);
  ok(r.data.has_skeleton && r.data.has_motions, 'скелет и движения взяты из файла', r.data);
  await call('screenshot_window');
  {
    const c2 = clipsOf(second).find((x) => x.name === motion) || clipsOf(second)[0];
    console.log(`    отличие от исходной модели в движении: ${JSON.stringify(apart(oldSkin, clip, skinOf(second), c2))} м`);
  }
  r = await call('save_to_painter', { model: second });
  ok(r.isError && /overwrite/.test(r.data), 'сохранить обратно без overwrite — отказ', r.data);
  r = await call('save_to_painter', { model: second, overwrite: true });
  ok(!r.isError && r.data.saved === fresh, 'сохранено в тот же файл без пути', r.data);
  fs.appendFileSync(fresh, Buffer.alloc(1));            // «в 3DPainter рисовали дальше»
  r = await call('save_to_painter', { model: second, overwrite: true });
  ok(r.isError && /newer layers/.test(r.data), 'файл с тех пор меняли — отказ', r.data);

  console.log('Файл с диска');
  r = await call('open_model_file', { path: plain });
  ok(!r.isError && r.data.model === 'prop' && r.data.has_texture === false && r.data.has_skeleton === false, 'GLB открыт', r.data);
  ok(fs.readFileSync(path.join(WS, 'out', 'prop', 'prop.glb')).equals(fs.readFileSync(plain)), 'файл взят байт в байт');
  r = await call('open_model_file', { path: plain });
  ok(r.isError && /replace_model_file/.test(r.data), 'имя занято — отказ', r.data);
  r = await call('open_model_file', { path: plain, replace: true });
  ok(!r.isError && r.data.replaced && fs.readdirSync(TRASH).some((f) => f.startsWith('out_prop')), 'replace: прежняя — в Корзине', r.data);
  r = await call('open_model_file', { path: fresh });
  ok(r.isError && /open_from_painter/.test(r.data), 'проект не той командой — подсказка', r.data);
  r = await call('open_model_file', { path: 'prop.glb' });
  ok(r.isError && /absolute/.test(r.data), 'путь не полный — отказ', r.data);
  // Модель со скелетом и движением — выгрузить и открыть заново.
  for (const format of ['glb', 'fbx']) {
    r = await call('export_animation', { model: MODEL, format, folder: GAME, file_name: `walk_${format}.${format}` });
    if (r.isError || /\.zip$/.test(r.data.saved)) { ok(false, `выгрузка ${format}`, r.data); continue; }
    r = await call('open_model_file', { path: r.data.saved });
    ok(!r.isError && r.data.has_texture && r.data.has_skeleton && r.data.has_motions, `${format.toUpperCase()} со скелетом: текстура, кости, движение`, r.data);
    if (r.isError || !r.data.has_motions) continue;
    const c2 = clipsOf(r.data.model)[0];
    const d = apart(oldSkin, clip, skinOf(r.data.model), c2);
    ok(d < 0.003, `${format.toUpperCase()}: движение то же (${typeof d === 'number' ? (d * 1000).toFixed(2) + ' мм' : JSON.stringify(d)})`, { frames: c2.frames, fps: c2.fps, name: c2.name });
    await call('screenshot_motion', { model: r.data.model, motion: c2.name, frame: 12, view: 'q34' });
  }
} catch (e) {
  ok(false, 'тест прервался', e.stack);
}
console.log(`\n${failed ? '✘' : '✔'} прошло ${pass}, не прошло ${failed}`);
done(failed ? 1 : 0);
