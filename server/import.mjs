// Модель с диска — в «Готовые модели» (out/<имя>/<имя>.glb), как она есть:
// метры, пол, развёртка, материалы и текстура не меняются. GLB копируется
// байт в байт; glTF, FBX и OBJ переводит в GLB Blender без окна.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ws } from './store.mjs';
import { UserError } from './errors.mjs';
import { convert } from './blender.mjs';
import { MODEL_EXT, trashModel, library } from './library.mjs';
import { facts } from './mesh-match.mjs';
import * as anim from './anim.mjs';

const isGlb = (f) => { const b = Buffer.alloc(4); const h = fs.openSync(f, 'r'); try { fs.readSync(h, b, 0, 4, 0); } finally { fs.closeSync(h); } return b.readUInt32LE(0) === 0x46546c67; };

// Любой формат → GLB; свой GLB отдаётся как есть. fn получает путь.
async function asGlb(src, fn) {
  const ext = path.extname(String(src)).toLowerCase();
  if (typeof src !== 'string' || !path.isAbsolute(src) || !MODEL_EXT.includes(ext)) throw new UserError('modelFileBad', { file: path.basename(String(src)) });
  if (!fs.existsSync(src) || !fs.statSync(src).isFile()) throw new UserError('modelFileBad', { file: path.basename(src) });
  if (ext === '.glb') {
    if (!isGlb(src)) throw new UserError('modelFileBad', { file: path.basename(src) });
    return fn(src);
  }
  const tmp = path.join(os.tmpdir(), `modelist_${process.pid}_${Date.now()}.glb`);
  try { await convert(src, tmp); return await fn(tmp); } finally { fs.rmSync(tmp, { force: true }); }
}

/** body: { path, name?, replace? } → { name, …facts } */
export async function openFile({ path: src, name, replace = false } = {}) {
  const stem = path.basename(String(src || ''), path.extname(String(src || ''))).replace(/[^\w.-]+/g, '_').replace(/^[._]+/, '').slice(0, 60) || 'model';
  const nm = name ? String(name) : stem;
  if (!/^[\w.-]+$/.test(nm) || nm.startsWith('.') || nm.length > 60) throw new UserError('badModelName', { name: nm });
  const taken = ['out', 'anim'].some((d) => fs.existsSync(path.join(ws(), d, nm)));
  if (taken && replace !== true) throw new UserError('modelExists', { name: nm });
  if (taken && anim.agentRunning(nm).length) throw new UserError('animBusy');
  return asGlb(src, (glb) => {
    const info = facts(glb);
    const dst = path.join(ws(), 'out', nm, `${nm}.glb`);
    const part = path.join(ws(), 'out', `.${nm}.part`);
    fs.mkdirSync(path.dirname(part), { recursive: true });
    fs.copyFileSync(glb, part);                       // сперва новый целиком, потом старый — в Корзину
    try {
      if (taken) { const r = trashModel(nm, { anim: true }); if (!r.ok) throw new UserError(r.code); }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(part, dst);
    } finally { fs.rmSync(part, { force: true }); }
    return { name: nm, replaced: taken, ...info };
  });
}

/** Новый файл той же сетки вместо файла модели. */
export const replaceWithFile = (name, src) => asGlb(src, (glb) => anim.replaceFile(name, glb));

/** Скелет и движения, найденные страницей в файле самой модели. */
export async function restoreFromFile(name, data) {
  return { restored: await anim.restore(name, data, path.join(ws(), 'out', name, `${name}.glb`)) };
}

export function modelFacts(name) {
  const m = library().find((x) => x.name === name);
  if (!m) throw new UserError('noModel');
  const f = path.join(ws(), anim.mainFile(m));
  return /\.glb$/i.test(f) ? facts(f) : { has_texture: null, materials: null };
}
