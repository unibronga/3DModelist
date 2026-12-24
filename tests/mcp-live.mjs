// Живая проверка: настоящий агент ставит движение на копии модели, и видно,
// что он сам посмотрел и нашёл (self_check). Тратит подписку Claude владельца —
// запускать редко, перед выпуском.
//
//   env -i HOME="$HOME" PATH="$PATH" USER="$USER" node tests/mcp-live.mjs <рабочая папка> <модель> <проект.3dpaint той же сетки> '<точки, JSON>' '<задача>' <папка снимков> [.app]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [SRC, MODEL, PAINT, POINTS, TASK, KEEP, APP] = process.argv.slice(2);
if (!KEEP) { console.log('не хватает параметров — см. начало файла'); process.exit(2); }
const PORT = 5394;
const TOKEN = 'live'.repeat(10);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modelist-live-test-')));
const [UD, WS, GAME] = ['userdata', 'workspace', 'game'].map((x) => path.join(tmp, x));
for (const d of [UD, GAME, KEEP]) fs.mkdirSync(d, { recursive: true });
const { prepare } = await import(path.join(ROOT, 'server', 'workspace.mjs'));
prepare(WS);
for (const d of ['out', 'anim']) fs.cpSync(path.join(SRC, d, MODEL), path.join(WS, d, MODEL), { recursive: true });
fs.copyFileSync(PAINT, path.join(GAME, 'hero.3dpaint'));
fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
  workspace: WS, onboarded: true, ui: { lang: 'ru', theme: 'dark', scale: 1 },
  claude: { mode: 'subscription', bin: '', configDir: '' },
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
  try { for (const d of ['clips', 'chat']) fs.cpSync(path.join(WS, 'anim', MODEL, d), path.join(KEEP, d), { recursive: true }); fs.copyFileSync(path.join(WS, 'anim', MODEL, 'skin.glb'), path.join(KEEP, 'skin.glb')); } catch { /* до движений не дошло */ }
  const gone = new Promise((r) => app.once('exit', r));
  app.kill();
  await Promise.race([gone, new Promise((r) => setTimeout(r, 8000))]);
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) { console.log('временная папка осталась:', tmp, e.code); }
  process.exit(code);
};
setTimeout(() => { console.log('✘ не уложился в 20 минут'); done(1); }, 1200000);

let rid = 0;
async function call(name, args = {}, as = name) {
  const r = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method: 'tools/call', params: { name, arguments: args } }),
  });
  const res = (await r.json()).result;
  const txt = res.content.find((c) => c.type === 'text')?.text;
  const img = res.content.find((c) => c.type === 'image')?.data;
  if (img) fs.writeFileSync(path.join(KEEP, `${as}.png`), Buffer.from(img, 'base64'));
  if (res.isError) throw new Error(`${name}: ${txt}`);
  try { return JSON.parse(txt); } catch { return txt; }
}
for (let i = 0; i < 80; i++) {
  if (await call('get_state').then((x) => x.app_version, () => null)) break;
  await new Promise((r) => setTimeout(r, 500));
}
try {
  await call('replace_model_file', { model: MODEL, path: path.join(GAME, 'hero.3dpaint') });
  await call('build_skeleton', { points: JSON.parse(POINTS), replace: true });
  const b = await call('bind_skeleton');
  for (const d of b.bind_report.details) console.log(d.whole ? 'целиком' : '  гнётся', String(d.verts).padStart(5), JSON.stringify(d.center), JSON.stringify(d.held_by));
  for (const view of ['front', 'left', 'back']) await call('bend_check', { view }, 'bend_' + view);
  await call('bend_check', { orbit: { yaw: 60, pitch: -10 }, focus: { bone: 'LeftUpperLeg' }, width: 1200, height: 1200 }, 'bend_knife');
  await call('create_motion', { name: 'живое', frames: 24, fps: 30, loop: false });
  const t0 = Date.now();
  await call('ask_animator', { motion: 'живое', text: TASK });
  let r;
  do { r = await call('wait_for_animator', { timeout_s: 60 }); } while (!r.finished);
  console.log(`агент: ${Math.round((Date.now() - t0) / 1000)} с\n` + JSON.stringify(r, null, 1));
  await call('motion_sheet', { motion: 'живое', views: ['front', 'left', 'back', 'bottom'], width: 1600 }, 'sheet');
  await call('motion_sheet', { motion: 'живое', orbit: { yaw: 35, pitch: -30 }, focus: { bone: 'LeftUpperArm' }, backfaces: 'magenta', width: 1600 }, 'armpit');
  await done(r.ok ? 0 : 1);
} catch (e) { console.log('✘', e.message); await done(1); }
