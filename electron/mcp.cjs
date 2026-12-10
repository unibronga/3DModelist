/**
 * MCP-сервер 3DModelist: другие сессии Claude (например, оркестратор игры)
 * управляют открытым окном — создают задачи, вписывают задание и референсы,
 * запускают агента, ждут, смотрят и выгружают модель.
 *
 * Здесь транспорт и всё, что требует диска: приём запросов, ключ, проверка
 * папок, чтение референсов, запись выгрузки, снимок окна. Сами действия —
 * на странице (`src/mcp.js`, `window.__mcp`): они нажимают те же кнопки и
 * заполняют те же поля, что человек, — всё видно в окне, обходных путей нет.
 *
 * Протокол — MCP поверх HTTP («Streamable HTTP») в простом виде, как у
 * 3DPainter: POST с JSON-RPC — ответ JSON, без сессий и потока событий.
 *
 * 🔴 Безопасность. Локальный порт — дверь для любой программы на машине:
 *   - слушаем только 127.0.0.1;
 *   - по умолчанию выключен — включает человек в «Настройках»;
 *   - без ключа (Authorization: Bearer …) не отвечаем;
 *   - запрос с заголовком Origin отклоняем (так ходят страницы браузера);
 *   - референсы читаем и выгрузку пишем только внутри разрешённых папок
 *     (рабочая папка + список человека); перезапись — только с overwrite.
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PORT = 5291;                       // 5290 — 3DPainter, 9876 — Blender, 8770 — сама студия
const DEFAULT_FOLDERS = ['~/AI_Projects/X_Project/Refs'];
const MAX_BODY = 1 << 20;
const MAX_REF_BYTES = 25 * 1024 * 1024;
const REF_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const FORMATS = ['glb', 'fbx', 'obj', 'blend'];

const INSTRUCTIONS =
  '3DModelist turns reference images into low-poly 3D models: an AI agent builds each model by script in ' +
  'Blender, stage by stage (0 spec, 1 form, 2 materials, 3 review, 5 delivery). Every tool acts in the visible ' +
  'window the way a person would (fields fill, buttons get pressed); the owner watches and may take over at any ' +
  'moment, so call get_state when unsure what is open.\n' +
  'Typical flow: get_state → new_task {name} → fill_task_form {brief, skip_spec_approval?} → add_references ' +
  '{paths} → start_task → wait_for_task (repeat until finished:true) → if waiting_for is "spec_approval": ' +
  'get_spec, then approve_spec or send_message with corrections; if "reply": read get_messages and answer with ' +
  'send_message → when stage 5 is done: screenshot_viewport to check, export_model {folder}.\n' +
  'Only one agent runs at a time across all tasks: start the next task after the previous turn has finished. ' +
  'A turn can take 10–40 minutes; wait_for_task returns after at most 120 s with progress, call it again. ' +
  'The paid image-to-3D generator, animation, "Improve model" and Painter bridge are not available here.';

// Инструменты — действия человека в окне. where: page — делает страница; main — оболочка.
const TOOLS = [
  {
    name: 'get_state',
    description: 'What the window shows now: open view (new task form / task / finished model), the open task with its status, stage and what it waits for, the form fields, which task is busy, Blender and setup problems.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_tasks',
    description: 'All tasks (left column, "Tasks"): id, name, model folder, status (new / running / waiting / done / error).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_models',
    description: 'All finished models (left column, "Finished models" — the out/ folder): name and files.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'open_task',
    description: 'Open a task in the window, as a click on it in the left column.',
    inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'Task id, name or model folder.' } }, required: ['task'] },
  },
  {
    name: 'open_model',
    description: 'Open a finished model in the window, as a click on it in "Finished models".',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Model name (folder in out/).' } }, required: ['name'] },
  },
  {
    name: 'new_task',
    description: 'Press "New model" and type the model name into a fresh form. Then use fill_task_form, add_references and start_task.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Model name; also becomes the folder name (letters, digits, _).' } },
      required: ['name'],
    },
  },
  {
    name: 'fill_task_form',
    description: 'Fill fields of the open "New model" form. Only the fields you pass change. The build route is always "agent by script".',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Model name.' },
        brief: { type: 'string', description: 'Task text for the agent: what the model is, sizes in metres, parts, pivot.' },
        modeler: { type: 'string', description: 'Modeler agent: "opus", "sonnet", "fable" (latest of the family) or an exact model id.' },
        effort: { type: 'string', enum: ['medium', 'high', 'max'], description: 'Depth of the modeler.' },
        critic: { type: 'string', description: 'Reviewer agent before delivery: "opus", "sonnet", "haiku", "fable", an exact id, or "off".' },
        skip_spec_approval: { type: 'boolean', description: 'true — the agent shows the spec and builds on without waiting for "ok".' },
      },
    },
  },
  {
    name: 'add_references',
    description: 'Attach reference images (PNG, JPEG, WebP) by absolute file path — to the open "New model" form, or to the open task. Paths must be inside folders allowed in Settings ▸ Claude access.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Absolute paths to image files.' },
        replace: { type: 'boolean', description: 'Form only: remove references already in the form first. Default false.' },
      },
      required: ['paths'],
    },
  },
  {
    name: 'start_task',
    description: 'Press "Create and start the agent" in the filled form: the task is created and its agent starts at stage 0 (spec). Fails if another agent is running or setup is incomplete.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'send_message',
    description: 'Type a message to the agent of the open task and press Send (or Start, if the agent has not run yet): answers, corrections, "continue".',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task id, name or folder; opens it first. Default: the open task.' },
        text: { type: 'string', description: 'Message text.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'approve_spec',
    description: 'Press the "ok" quick reply: accept the spec (or the last proposal) so the agent builds on.',
    inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'Task id, name or folder. Default: the open task.' } } },
  },
  {
    name: 'stop_task',
    description: 'Press "Stop": end the running agent turn of the task. Work done so far is kept.',
    inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'Task id, name or folder. Default: the open task.' } } },
  },
  {
    name: 'wait_for_task',
    description: 'Wait until the agent turn of the task ends, at most timeout_s seconds. Returns finished, status, stage, what the task waits for (spec_approval / reply / delivered), the current action, elapsed time and new agent messages since `after`.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task id, name or folder. Default: the open task.' },
        timeout_s: { type: 'number', minimum: 1, maximum: 120, description: 'Max wait in seconds (1–120, default 60).' },
        after: { type: 'integer', minimum: 0, description: 'Message cursor from a previous call; only newer messages are returned.' },
      },
    },
  },
  {
    name: 'get_messages',
    description: 'Messages of the task chat: agent texts, your messages, errors and system notes (tool calls omitted). Use `after` as a cursor.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task id, name or folder. Default: the open task.' },
        after: { type: 'integer', minimum: 0, description: 'Return only messages after this cursor (from next_cursor).' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max messages, newest last (default 30).' },
      },
    },
  },
  {
    name: 'get_spec',
    description: 'Text of the task spec (refs/<folder>/spec.md) written by the agent at stage 0.',
    inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'Task id, name or folder. Default: the open task.' } } },
  },
  {
    name: 'screenshot_window',
    description: 'PNG of the whole 3DModelist window as the owner sees it.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'screenshot_viewport',
    description: 'PNG of the 3D view of the model shown in the window, from a chosen side and in a chosen display mode (the window switches visibly).',
    inputSchema: {
      type: 'object',
      properties: {
        view: { type: 'string', enum: ['front', 'q34', 'right', 'back', 'left', 'top'], description: 'Camera side; q34 — three-quarter. Default: keep the current camera.' },
        mode: { type: 'string', enum: ['material', 'clay', 'wire', 'normals'], description: 'Display mode. Default: keep the current one.' },
      },
    },
  },
  {
    name: 'export_model',
    description: 'Save a model file into a folder: the task result (newest file in out/<folder>/, else the newest version) or a finished model. Same as Download in the window. OBJ comes as a zip with its material and textures.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task id, name or folder. Give task or model; default: what is open.' },
        model: { type: 'string', description: 'Finished model name (folder in out/).' },
        file: { type: 'string', description: 'For a finished model with several files: file name inside out/<model>/.' },
        format: { type: 'string', enum: FORMATS, description: 'glb (default), fbx, obj or blend.' },
        folder: { type: 'string', description: 'Absolute destination folder, inside a folder allowed in Settings ▸ Claude access. Created if missing.' },
        file_name: { type: 'string', description: 'File name to write. Default: <model>.<format>.' },
        overwrite: { type: 'boolean', description: 'Replace an existing file. Default false — an existing file is an error.' },
      },
      required: ['folder'],
    },
  },
  {
    name: 'mark_done',
    description: 'Press "Done" under the model: the task is finished and moves to the done state.',
    inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'Task id, name or folder. Default: the open task.' } } },
  },
  {
    name: 'delete_task',
    description: 'Delete a task: its chat and versions go to the Trash; the finished model files in out/ stay. Requires confirm:true.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task id, name or folder.' },
        confirm: { type: 'boolean', description: 'Must be true.' },
      },
      required: ['task', 'confirm'],
    },
  },
  {
    name: 'blender_status',
    description: 'Blender connection: found or not, running or not, version and open file. A closed Blender is fine — the app starts it without a window when an agent turn starts.',
    inputSchema: { type: 'object', properties: {} },
  },
];

const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1) }] });
const fail = (msg) => ({ content: [{ type: 'text', text: msg }], isError: true });
const expand = (p) => String(p || '').replace(/^~(?=$|\/)/, os.homedir());

function realOrNull(p) { try { return fs.realpathSync(p); } catch { return null; } }
// Настоящий путь: для несуществующего — настоящий путь ближайшей существующей папки + остаток.
function realPath(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    const r = realOrNull(cur);
    if (r) return path.join(r, ...rest.reverse());
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(p);
    rest.push(path.basename(cur));
    cur = up;
  }
}

class McpServer {
  /**
   * @param {object} o
   * @param {string} o.file настройки сервера (включён, порт, ключ, папки)
   * @param {() => Electron.WebContents|null} o.page окно
   * @param {() => string} o.serverUrl адрес встроенного сервера студии
   * @param {() => string} o.workspace рабочая папка
   * @param {string} o.version версия программы
   */
  constructor({ file, page, serverUrl, workspace, version }) {
    Object.assign(this, { file, page, serverUrl, workspace, version });
    this.server = null;
    this.error = null;
    this.lastCall = 0;
    this.cfg = this._load();
  }

  _load() {
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* первый запуск */ }
    if (typeof cfg.token !== 'string' || cfg.token.length < 32) cfg.token = crypto.randomBytes(24).toString('hex');
    if (!Number.isInteger(cfg.port) || cfg.port < 1024 || cfg.port > 65535) cfg.port = DEFAULT_PORT;
    if (!Array.isArray(cfg.folders)) cfg.folders = DEFAULT_FOLDERS.slice();
    cfg.folders = cfg.folders.filter((f) => typeof f === 'string' && f.trim());
    cfg.enabled = cfg.enabled === true;
    return cfg;
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.cfg, null, 1), { mode: 0o600 });   // ключ — секрет
    } catch (e) {
      console.error('[3DModelist] mcp: не сохранил настройки:', e.message);
    }
  }

  /** Для «Настроек» и строки в окне. */
  state() {
    const url = `http://127.0.0.1:${this.cfg.port}/mcp`;
    return {
      enabled: this.cfg.enabled,
      running: !!this.server,
      port: this.cfg.port,
      url,
      token: this.cfg.token,
      command: `claude mcp add --transport http 3dmodelist ${url} --header "Authorization: Bearer ${this.cfg.token}"`,
      folders: this.cfg.folders,
      workspace: this.workspace() || '',
      error: this.error,
      lastCall: this.lastCall,
    };
  }

  async update({ enabled, folders, port } = {}) {
    if (Array.isArray(folders)) this.cfg.folders = folders.map((f) => String(f).trim()).filter((f) => path.isAbsolute(expand(f)));
    const portChanged = Number.isInteger(port) && port >= 1024 && port <= 65535 && port !== this.cfg.port;
    if (portChanged) this.cfg.port = port;
    if (typeof enabled === 'boolean') this.cfg.enabled = enabled;
    this._save();
    if (portChanged && this.server) await this.stop();
    if (this.cfg.enabled) await this.start(); else await this.stop();
    this.pushStatus();
    return this.state();
  }

  async newKey() {
    this.cfg.token = crypto.randomBytes(24).toString('hex');
    this._save();
    return this.state();
  }

  start() {
    if (this.server) return Promise.resolve();
    this.error = null;
    return new Promise((resolve) => {
      const srv = http.createServer((req, res) => this._handle(req, res));
      srv.on('error', (e) => {
        this.error = e.code === 'EADDRINUSE' ? `port ${this.cfg.port} is busy` : e.message;
        console.error('[3DModelist] mcp:', this.error);
        this.server = null;
        resolve();
      });
      srv.listen(this.cfg.port, '127.0.0.1', () => {
        this.server = srv;
        console.log(`[3DModelist] mcp: слушаю http://127.0.0.1:${this.cfg.port}/mcp`);
        resolve();
      });
    });
  }

  stop() {
    if (!this.server) return Promise.resolve();
    const srv = this.server;
    this.server = null;
    return new Promise((resolve) => { srv.close(() => resolve()); srv.closeAllConnections?.(); });
  }

  /** Строка в окне: включён ли сервер и чем сейчас занят. */
  pushStatus(activity) {
    const wc = this.page();
    if (!wc || wc.isDestroyed()) return;
    const st = { enabled: this.cfg.enabled, running: !!this.server, port: this.cfg.port, error: this.error, activity: activity ?? null };
    wc.executeJavaScript(`window.__mcp && window.__mcp.status(${JSON.stringify(st)})`).catch(() => {});
  }

  /* ── HTTP ────────────────────────────────────────────────────── */

  _authorized(req) {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    if (!m) return false;
    const a = Buffer.from(m[1].trim());
    const b = Buffer.from(this.cfg.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  _handle(req, res) {
    const send = (code, body, headers = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    if (req.headers.origin) return send(403, { error: 'Browser requests are not accepted.' });
    if ((req.url || '').split('?')[0] !== '/mcp') return send(404, { error: 'Not found. The endpoint is /mcp.' });
    if (!this._authorized(req)) return send(401, { error: 'Missing or wrong key. Copy the connection line from 3DModelist ▸ Settings ▸ Claude access.' }, { 'WWW-Authenticate': 'Bearer' });
    if (req.method !== 'POST') return send(405, undefined, { Allow: 'POST' });

    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { send(413, { error: 'Request too large.' }); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      let msg;
      try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
        return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const batch = Array.isArray(msg) ? msg : [msg];
      const out = [];
      for (const m of batch) {
        const r = await this._rpc(m);
        if (r) out.push(r);
      }
      if (!out.length) return send(202);
      send(200, Array.isArray(msg) ? out : out[0]);
    });
  }

  /* ── JSON-RPC ────────────────────────────────────────────────── */

  async _rpc(m) {
    if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
      return { jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32600, message: 'Invalid request' } };
    }
    const isNote = m.id === undefined || m.id === null;
    const ok = (result) => (isNote ? null : { jsonrpc: '2.0', id: m.id, result });
    const err = (code, message) => (isNote ? null : { jsonrpc: '2.0', id: m.id, error: { code, message } });
    try {
      switch (m.method) {
        case 'initialize': {
          const asked = m.params?.protocolVersion;
          return ok({
            protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: '3dmodelist', title: '3DModelist', version: this.version },
            instructions: INSTRUCTIONS,
          });
        }
        case 'ping': return ok({});
        case 'tools/list': return ok({ tools: TOOLS });
        case 'tools/call': {
          const name = m.params?.name;
          const args = m.params?.arguments || {};
          if (!TOOLS.some((x) => x.name === name)) return err(-32602, `Unknown tool: ${name}`);
          return ok(await this._call(name, args));
        }
        default:
          if (m.method.startsWith('notifications/')) return null;
          return err(-32601, `Method not found: ${m.method}`);
      }
    } catch (e) {
      return err(-32603, e.message);
    }
  }

  async _call(name, args) {
    this.lastCall = Date.now();
    this.pushStatus(name);
    try {
      switch (name) {
        case 'screenshot_window': return await this._windowShot();
        case 'add_references': return await this._addRefs(args);
        case 'export_model': return await this._export(args);
        case 'screenshot_viewport': {
          const r = await this._page(name, args, 30);
          const data = /^data:image\/png;base64,(.+)$/.exec(r?.image || '');
          if (!data) return fail('No image.');
          return { content: [{ type: 'image', data: data[1], mimeType: 'image/png' }, { type: 'text', text: JSON.stringify(r.info) }] };
        }
        case 'wait_for_task': {
          const lim = Math.min(120, Math.max(1, Number(args.timeout_s) || 60));
          return text(await this._page(name, { ...args, timeout_s: lim }, lim + 15));
        }
        default: return text(await this._page(name, args, 30));
      }
    } catch (e) {
      return fail(e.message);
    } finally {
      this.lastCall = Date.now();
      this.pushStatus(null);
    }
  }

  /** Позвать страницу. Аргументы — только через JSON: в текст скрипта не попадает ничего сырого. */
  async _page(fn, args, limitS) {
    const wc = this.page();
    if (!wc || wc.isDestroyed()) throw new Error('The 3DModelist window is closed.');
    const js = `(window.__mcp ? window.__mcp.call(${JSON.stringify(fn)}, ${JSON.stringify(args ?? {})})`
      + ` : Promise.reject(new Error('3DModelist is still starting, try again in a few seconds.')))`;
    let timer;
    const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`Timed out after ${limitS} s.`)), limitS * 1000); });
    try { return await Promise.race([wc.executeJavaScript(js), limit]); } finally { clearTimeout(timer); }
  }

  /* ── папки ───────────────────────────────────────────────────── */

  roots() {
    return [this.workspace(), ...this.cfg.folders.map(expand)].filter(Boolean).map((r) => realOrNull(r)).filter(Boolean);
  }

  allowed(p) {
    if (typeof p !== 'string' || !path.isAbsolute(expand(p))) return null;
    const real = realPath(expand(p));
    return this.roots().some((r) => real === r || real.startsWith(r + path.sep)) ? real : null;
  }

  deniedText(p) {
    return `Not allowed: ${p}. Allowed folders: ${this.roots().join(', ') || '(none)'} — the owner sets them in 3DModelist ▸ Settings ▸ Claude access.`;
  }

  /* ── действия оболочки ───────────────────────────────────────── */

  async _windowShot() {
    const wc = this.page();
    if (!wc || wc.isDestroyed()) return fail('The 3DModelist window is closed.');
    let img = await wc.capturePage();
    const { width } = img.getSize();
    if (width > 1600) img = img.resize({ width: 1600 });
    return { content: [{ type: 'image', data: img.toPNG().toString('base64'), mimeType: 'image/png' }] };
  }

  async _addRefs({ paths, replace }) {
    if (!Array.isArray(paths) || !paths.length) return fail('paths must be a non-empty array of absolute file paths.');
    if (paths.length > 12) return fail('At most 12 images per call.');
    const files = [];
    for (const p of paths) {
      const real = this.allowed(p);
      if (!real) return fail(this.deniedText(p));
      const type = REF_EXT[path.extname(real).toLowerCase()];
      if (!type) return fail(`Not an image (PNG, JPEG or WebP): ${p}`);
      let st;
      try { st = fs.statSync(real); } catch { return fail(`File not found: ${p}`); }
      if (!st.isFile()) return fail(`Not a file: ${p}`);
      if (st.size > MAX_REF_BYTES) return fail(`Image too large (over 25 MB): ${p}`);
      files.push({ name: path.basename(real), data: `data:${type};base64,${fs.readFileSync(real).toString('base64')}` });
    }
    return text(await this._page('add_references', { files, replace: replace === true }, 60));
  }

  async _export(args) {
    const fmt = args.format || 'glb';
    if (!FORMATS.includes(fmt)) return fail(`format must be one of: ${FORMATS.join(', ')}.`);
    if (typeof args.folder !== 'string' || !path.isAbsolute(expand(args.folder))) return fail('folder must be an absolute path.');
    const dir = this.allowed(args.folder);
    if (!dir) return fail(this.deniedText(args.folder));
    if (args.file_name != null && (typeof args.file_name !== 'string' || !/^[^/\\]+$/.test(args.file_name) || args.file_name.startsWith('.'))) {
      return fail('file_name must be a plain file name without folders.');
    }
    // Страница открывает, что выгружаем, и говорит, какой это файл.
    const src = await this._page('export_prepare', { ...args, format: fmt }, 30);
    const want = fmt === 'obj' ? '.zip' : '.' + fmt;
    let name = args.file_name || `${src.name}${fmt === 'obj' ? '_obj.zip' : '.' + fmt}`;
    if (!name.toLowerCase().endsWith(want)) name += want;
    const dst = path.join(dir, name);
    if (fs.existsSync(dst) && args.overwrite !== true) return fail(`File exists: ${dst}. Pass overwrite:true to replace it.`);

    const q = new URLSearchParams({ path: src.path, fmt, name: src.name });
    if (src.face) q.set('face', src.face);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 180000);
    try {
      const r = await fetch(`${this.serverUrl()}api/export?${q}`, { signal: ctl.signal });
      if (!r.ok) {
        const e = await r.json().catch(() => ({}));
        return fail(`Export failed: ${e.error || r.statusText}`);
      }
      const buf = Buffer.from(await r.arrayBuffer());
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(dst + '.part', buf);
      fs.renameSync(dst + '.part', dst);
      await this._page('notify', { key: 'mcp.exported', params: { path: dst } }, 5).catch(() => {});
      return text({ saved: dst, bytes: buf.length, source: src.path, format: fmt });
    } catch (e) {
      try { fs.rmSync(dst + '.part', { force: true }); } catch { /* нечего */ }
      return fail(e.name === 'AbortError' ? 'Export timed out after 180 s.' : `Export failed: ${e.message}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = { McpServer, TOOLS, DEFAULT_PORT };
