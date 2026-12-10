// Тест MCP-сервера 3DModelist: поднимает приложение на своей временной папке
// (настройки владельца и его рабочая папка не трогаются), включает доступ
// для Claude и проходит цепочку «создать → ввести → запустить → дождаться →
// выгрузить» тем же протоколом, что Claude Code. Агент — подставной
// (tests/fake-claude.mjs): секунды и ни копейки.
//
//   node tests/mcp-chain.mjs                 — исходники (сначала npx vite build)
//   node tests/mcp-chain.mjs <путь к .app>   — собранное приложение
//
// Окно не показывается (MODELIST_HEADLESS=1). Порт теста — 5391, не 5291.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5391;
const TOKEN = 'test'.repeat(10);
const URL = `http://127.0.0.1:${PORT}/mcp`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'modelist-mcp-'));
const UD = path.join(tmp, 'userdata');
const WS = path.join(tmp, 'workspace');
const REFS = path.join(tmp, 'game', 'Refs', 'scene-01', 'models', 'crate');
const EXPORT = path.join(tmp, 'game', 'assets');
const OUTSIDE = path.join(tmp, 'outside');

let pass = 0;
let failed = 0;
const ok = (cond, what, extra) => {
  if (cond) { pass++; console.log('  ✔', what); } else { failed++; console.log('  ✘', what, extra !== undefined ? '→ ' + JSON.stringify(extra).slice(0, 400) : ''); }
};

// PNG 2×2 — референс.
function png() {
  const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.from([0, 200, 120, 60, 200, 120, 60, 0, 200, 120, 60, 200, 120, 60]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ── подготовка: своя папка данных, рабочая папка с набором, референсы ──
fs.mkdirSync(UD, { recursive: true });
fs.mkdirSync(REFS, { recursive: true });
fs.mkdirSync(OUTSIDE, { recursive: true });
fs.writeFileSync(path.join(REFS, 'front.png'), png());
fs.writeFileSync(path.join(OUTSIDE, 'secret.png'), png());
const { prepare } = await import(path.join(ROOT, 'server', 'workspace.mjs'));
prepare(WS);
fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
  workspace: WS, onboarded: true, ui: { lang: 'en', theme: 'dark', scale: 1 },
  claude: { mode: 'subscription', bin: path.join(ROOT, 'tests', 'fake-claude.mjs'), configDir: '' },
  // Blender «есть», но не отвечает: студия пробует поднять его и идёт дальше — подставному агенту он не нужен.
  blender: { bin: '/usr/bin/true', port: 9899 },
}));
fs.writeFileSync(path.join(UD, 'mcp.json'), JSON.stringify({ enabled: true, port: PORT, token: TOKEN, folders: [path.join(tmp, 'game')] }));

const appPath = process.argv[2];
const exe = appPath ? path.join(appPath, 'Contents', 'MacOS', path.basename(appPath, '.app')) : path.join(ROOT, 'node_modules', '.bin', 'electron');
const app = spawn(exe, appPath ? [] : ['.'], {
  cwd: ROOT, env: { ...process.env, MODELIST_USER_DATA: UD, MODELIST_HEADLESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
app.stdout.on('data', (c) => { log += c; });
app.stderr.on('data', (c) => { log += c; });
const done = async (code) => {
  if (code) console.log('\n— лог приложения —\n' + log.split('\n').slice(-30).join('\n'));
  // Сначала дождаться выхода приложения: иначе оно ещё пишет во временную папку.
  const gone = new Promise((r) => app.once('exit', r));
  app.kill();
  await Promise.race([gone, new Promise((r) => setTimeout(r, 8000))]);
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) { console.log('временная папка осталась:', tmp, e.code); }
  process.exit(code);
};
setTimeout(() => { console.log('✘ тест не уложился в 4 минуты'); done(1); }, 240000);

// ── клиент MCP ──
let rid = 0;
async function rpc(method, params, headers = {}) {
  const r = await fetch(URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${TOKEN}`, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function call(name, args = {}) {
  const { body } = await rpc('tools/call', { name, arguments: args });
  if (body?.error) return { error: body.error.message };
  const res = body.result;
  const txt = res.content.find((c) => c.type === 'text')?.text;
  let data = null;
  try { data = JSON.parse(txt); } catch { data = txt; }
  return { isError: !!res.isError, data, content: res.content };
}

// Ждём сервер (до 40 с) и окно (__mcp появляется после загрузки страницы).
for (let i = 0; i < 80; i++) {
  try { const r = await rpc('ping'); if (r.status === 200) break; } catch { /* ещё поднимается */ }
  await new Promise((r) => setTimeout(r, 500));
}
for (let i = 0; i < 40; i++) {
  const s = await call('get_state').catch(() => null);
  if (s && !s.isError && s.data?.app_version) break;
  await new Promise((r) => setTimeout(r, 500));
}

console.log('Безопасность');
ok((await fetch(URL, { method: 'POST', body: '{}' })).status === 401, 'без ключа — 401');
ok((await fetch(URL, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, Origin: 'http://evil.example' }, body: '{}' })).status === 403, 'запрос из браузера (Origin) — 403');

console.log('Протокол');
const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
ok(init.body?.result?.serverInfo?.name === '3dmodelist', 'initialize', init.body);
const list = await rpc('tools/list', {});
const names = (list.body?.result?.tools || []).map((x) => x.name);
ok(names.length >= 20 && names.includes('export_model'), `tools/list: ${names.length} инструментов`);

console.log('Цепочка');
let s = await call('get_state');
ok(!s.isError && s.data.view && s.data.blender, 'get_state', s.data);
s = await call('blender_status');
ok(!s.isError && s.data.found === true, 'blender_status', s.data);
s = await call('new_task', { name: 'crate' });
ok(!s.isError && s.data.name === 'crate', 'new_task', s.data);
s = await call('fill_task_form', { brief: 'Wooden crate 1 × 1 × 1 m, pivot at the bottom centre.', modeler: 'sonnet', effort: 'medium', critic: 'off' });
ok(!s.isError && s.data.brief.startsWith('Wooden crate') && s.data.modeler === 'sonnet' && s.data.critic === 'off', 'fill_task_form', s.data);
s = await call('add_references', { paths: [path.join(OUTSIDE, 'secret.png')] });
ok(s.isError && /Not allowed/.test(s.data), 'референс вне разрешённых папок — отказ', s.data);
s = await call('add_references', { paths: [path.join(REFS, 'front.png')] });
ok(!s.isError && s.data.references.length === 1, 'add_references', s.data);
s = await call('start_task');
ok(!s.isError && s.data.id && s.data.folder === 'crate', 'start_task', s.data);
const taskId = s.data?.id;

let w;
for (let i = 0; i < 6; i++) {
  w = await call('wait_for_task', { task: taskId, timeout_s: 30 });
  if (w.data?.finished) break;
}
ok(w.data?.finished && w.data.waiting_for === 'spec_approval', 'wait_for_task → ждёт одобрения спеки', w.data);
s = await call('get_spec', { task: taskId });
ok(!s.isError && /Габариты/.test(s.data.spec || ''), 'get_spec', s.data);
s = await call('get_messages', { task: taskId });
ok(!s.isError && s.data.messages.some((m) => m.kind === 'agent' && /Спека/.test(m.text)), 'get_messages', s.data);
s = await call('approve_spec', { task: taskId });
ok(!s.isError && s.data.status === 'running', 'approve_spec', s.data);
for (let i = 0; i < 6; i++) {
  w = await call('wait_for_task', { task: taskId, timeout_s: 30 });
  if (w.data?.finished) break;
}
ok(w.data?.finished && w.data.waiting_for === 'delivered' && w.data.outputs.includes('out/crate/crate.glb'), 'wait_for_task → модель выдана', w.data);

// MCP_SHOTS=<папка> — сохранить снимки, чтобы посмотреть глазами.
const keep = (res, file) => { if (process.env.MCP_SHOTS && res.content?.[0]?.type === 'image') fs.writeFileSync(path.join(process.env.MCP_SHOTS, file), Buffer.from(res.content[0].data, 'base64')); };
await new Promise((r) => setTimeout(r, 1500));      // модель задачи успевает встать в окно
s = await call('screenshot_window');
ok(!s.isError && s.content?.[0]?.type === 'image' && s.content[0].data.length > 1000, 'screenshot_window');
keep(s, 'window.png');
s = await call('screenshot_viewport', { view: 'front', mode: 'clay' });
ok(!s.isError && s.content?.[0]?.type === 'image', 'screenshot_viewport', s.data);
keep(s, 'viewport.png');

s = await call('export_model', { task: taskId, folder: OUTSIDE });
ok(s.isError && /Not allowed/.test(s.data), 'выгрузка вне разрешённых папок — отказ', s.data);
s = await call('export_model', { task: taskId, folder: path.join(EXPORT, 'crate'), format: 'glb' });
ok(!s.isError && fs.existsSync(path.join(EXPORT, 'crate', 'crate.glb')), 'export_model', s.data);
s = await call('export_model', { task: taskId, folder: path.join(EXPORT, 'crate'), format: 'glb' });
ok(s.isError && /overwrite/.test(s.data), 'повторная выгрузка без overwrite — отказ', s.data);
s = await call('export_model', { task: taskId, folder: path.join(EXPORT, 'crate'), format: 'glb', overwrite: true });
ok(!s.isError, 'повторная выгрузка с overwrite', s.data);

s = await call('mark_done', { task: taskId });
ok(!s.isError && s.data.status === 'done', 'mark_done', s.data);
s = await call('list_models');
ok(!s.isError && s.data.some((m) => m.name === 'crate'), 'list_models', s.data);
s = await call('delete_task', { task: taskId });
ok(s.isError && /confirm/.test(s.data), 'удаление без confirm — отказ', s.data);
s = await call('list_tasks');
ok(!s.isError && s.data.some((x) => x.id === taskId), 'list_tasks', s.data);

console.log('Без подтверждения спеки и сообщение агенту');
await call('new_task', { name: 'barrel' });
await call('fill_task_form', { brief: 'Barrel 0.6 m', skip_spec_approval: true, critic: 'off' });
await call('add_references', { paths: [path.join(REFS, 'front.png')] });
s = await call('start_task');
ok(!s.isError && s.data.options.skip_spec_approval === true, 'start_task с skip_spec_approval', s.data);
const t2 = s.data?.id;
for (let i = 0; i < 6; i++) { w = await call('wait_for_task', { task: t2, timeout_s: 30 }); if (w.data?.finished) break; }
ok(w.data?.finished && w.data.waiting_for === 'delivered', 'выдано без остановки на спеке', w.data);
s = await call('send_message', { task: t2, text: 'Make it 0.1 m taller.' });
ok(!s.isError && s.data.status === 'running', 'send_message', s.data);
s = await call('send_message', { task: t2, text: 'again' });
ok(s.isError && /working/.test(s.data), 'сообщение, пока агент работает, — отказ', s.data);
for (let i = 0; i < 6; i++) { w = await call('wait_for_task', { task: t2, timeout_s: 30, after: 0 }); if (w.data?.finished) break; }
ok(w.data?.finished && w.data.new_messages.some((m) => m.kind === 'user' && /taller/.test(m.text)), 'ход после сообщения закончен', w.data);
s = await call('get_state');
keep(await call('screenshot_window'), 'window2.png');
ok(!s.isError && s.data.view === 'task' && s.data.task.id === t2, 'get_state показывает открытую задачу', s.data);

console.log(`\n${failed ? '✘' : '✔'} пройдено ${pass}, не прошло ${failed}`);
done(failed ? 1 : 0);
