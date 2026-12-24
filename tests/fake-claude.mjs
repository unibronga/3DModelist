#!/usr/bin/env node
// Подставной `claude` для теста MCP (tests/mcp-chain.mjs): говорит тем же
// stream-json, что настоящий, и за секунды делает то, что агент делает за
// полчаса, — спека, табло этапов, файл модели в out/. Денег и подписки не тратит.
//
// Первый ход: спека → если ворота сняты (галка «Без подтверждения спеки»),
// сразу модель и выдача; иначе — конец хода, ждём «ок». Следующий ход — модель.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('9.9.9 (fake claude)'); process.exit(0); }
// Вход по подписке студия проверяет сама (`claude auth status`) — отвечаем «не вошёл» и ничего не пишем.
if (!args.includes('-p')) { console.log('{"loggedIn":false}'); process.exit(0); }

const prompt = fs.readFileSync(0, 'utf8');
const ws = process.cwd();
const resume = args.indexOf('--resume');
const sid = resume >= 0 ? args[resume + 1] : crypto.randomUUID();
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const say = (text) => out({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const pipe = (...a) => { try { execFileSync('python3', [path.join(ws, 'tools', 'pipe'), ...a], { cwd: ws, env: { ...process.env, PIPE_NO_OPEN: '1' } }); } catch { /* табло — не главное */ } };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Агент движений (server/anim.mjs). Нарочно ставит таз ниже пола — программа
// должна поднять сама — и начинает с позы другого движения, если его назвали.
if (/Ты — аниматор персонажа|Вот твоё движение глазами/.test(prompt)) {
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'fake-claude' });
  await pause(/подумай подольше/.test(prompt) ? 20000 : 1200);
  // Листы стыков обещаны в просьбе — они должны лежать на диске.
  const sheets = [...prompt.matchAll(/(\/\S+\.png)/g)].map((m) => m[1]);
  const lost = sheets.filter((f) => !fs.existsSync(f));
  let result = lost.length ? `Нет листов: ${lost.join(', ')}` : `Проверил: всё на месте, листов ${sheets.length}.\n\`\`\`check\n[{"place":"left_armpit","found":"чисто","fixed":false},{"place":"neck","found":"чисто","fixed":false}]\n\`\`\``;
  if (/Ты — аниматор/.test(prompt)) {
    const ask = prompt.slice(prompt.lastIndexOf('Просьба человека:'));
    const m = /начни с «([^»]+)» кадр (\d+)/.exec(ask);
    const down = { Hips: { r: [0, 0, 0], p: [0, -0.05, 0] }, LeftUpperArm: { r: [0, 0, -30] }, RightUpperArm: { r: [0, 0, 30] } };
    const keys = [m ? { f: 0, e: 'smooth', from: { motion: m[1], frame: Number(m[2]) } } : { f: 0, bones: { Hips: { r: [0, 0, 0], p: [0, 0, 0] } } }, { f: 10, e: 'smooth', bones: down }, { f: 20, e: 'smooth', bones: down }];
    result = 'Сделал приседание.\n```json\n' + JSON.stringify({ frames: 20, fps: 30, loop: false, keys }) + '\n```';
  }
  out({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0 });
  process.exit(0);
}

// Папка модели — из первого промпта; на следующих ходах — из памяти сессии.
const memo = path.join(ws, 'runs', 'fake-claude.json');
const mem = fs.existsSync(memo) ? JSON.parse(fs.readFileSync(memo, 'utf8')) : {};
const slug = /Папка модели: (\S+) \(/.exec(prompt)?.[1] || mem[sid];
mem[sid] = slug;
fs.mkdirSync(path.dirname(memo), { recursive: true });
fs.writeFileSync(memo, JSON.stringify(mem));

// Треугольник в GLB — самая маленькая настоящая модель.
function glb() {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const bin = Buffer.from(pos.buffer);
  const json = Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name: 'Tri' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteLength: bin.length }], buffers: [{ byteLength: bin.length }],
  }));
  const pad = (b, c) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4, c)]);
  const j = pad(json, 0x20);
  const b = pad(bin, 0);
  const head = Buffer.alloc(12);
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + j.length + 8 + b.length, 8);
  const ch = (buf, type) => { const h = Buffer.alloc(8); h.writeUInt32LE(buf.length, 0); h.writeUInt32LE(type, 4); return Buffer.concat([h, buf]); };
  return Buffer.concat([head, ch(j, 0x4e4f534a), ch(b, 0x004e4942)]);
}

async function build() {
  pipe('done', '0', 'спека принята');
  pipe('start', '1', 'форма');
  await pause(1500);
  fs.mkdirSync(path.join(ws, 'out', slug), { recursive: true });
  fs.writeFileSync(path.join(ws, 'out', slug, `${slug}.glb`), glb());
  pipe('done', '1', 'форма: 1 треуг.');
  pipe('skip', '2', 'тест');
  pipe('skip', '3', 'тест');
  pipe('start', '5', 'выдача');
  pipe('done', '5', `out/${slug}/${slug}.glb`);
  say(`Готово: out/${slug}/${slug}.glb`);
}

out({ type: 'system', subtype: 'init', session_id: sid, model: 'fake-claude' });
if (resume < 0) {
  pipe('start', '0', 'спека');
  fs.mkdirSync(path.join(ws, 'refs', slug), { recursive: true });
  fs.writeFileSync(path.join(ws, 'refs', slug, 'spec.md'), '# Спека\n\nГабариты: 1.00 × 1.00 × 0.00 м\nПолигонаж: 1–10 треуг.\n');
  say('Спека: треугольник 1 × 1 м.');
  await pause(1500);
  if (/подтверждать спеку человек не будет/.test(prompt)) await build();
} else {
  await build();
}
out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 3000, total_cost_usd: 0 });
