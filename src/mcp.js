// Инструменты для других сессий Claude (MCP) — на странице.
//
// Транспорт, ключ, папки и диск — в оболочке (electron/mcp.cjs): она
// принимает запрос и зовёт window.__mcp.call(имя, аргументы). Здесь — сами
// действия, и делаются они так же, как у человека: открывается та же
// задача, печатается текст в те же поля, «нажимаются» те же кнопки (кнопка
// вспыхивает), идёт тот же прогресс. Скрытых путей мимо интерфейса нет —
// владелец видит всё и может перехватить управление в любой момент.
//
// Ответы — по-английски: их читает другая сессия Claude, не человек.

import * as THREE from 'three';
import { $, api, toast, fileUrl, base, errText } from './ui.js';
import { t } from './i18n.js';
import { exportName } from './anim-clip.js';

const fromBase64 = (s) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'];
const STAGE_NAMES = { 0: 'spec', 1: 'form', 2: 'materials', 3: 'review', 5: 'delivery' };
// Что делает Claude — словами для строки в окне.
const ACT = {
  get_state: 'look', list_tasks: 'look', list_models: 'look', get_messages: 'look', get_spec: 'look', blender_status: 'look',
  open_task: 'open', open_model: 'open', new_task: 'form', fill_task_form: 'form', add_references: 'refs',
  start_task: 'start', send_message: 'message', approve_spec: 'message', stop_task: 'stop', wait_for_task: 'wait',
  screenshot_window: 'shot', screenshot_viewport: 'shot', export_model: 'export', mark_done: 'done', delete_task: 'delete',
  open_animation: 'anim', list_motions: 'anim', get_motion_messages: 'anim', bend_check: 'anim', screenshot_motion: 'shot', motion_sheet: 'shot',
  build_skeleton: 'rig', bind_skeleton: 'bind', create_motion: 'motion', delete_motion: 'motion',
  open_model_file: 'file', open_from_painter: 'file', replace_model_file: 'replace',
  ask_animator: 'ask', wait_for_animator: 'askWait', stop_animator: 'stop', export_animation: 'export', save_to_painter: 'paint',
};
// Отказы, после которых Claude должен знать, что делать дальше.
const SAY = {
  modelExists: (p) => `A finished model named ${p.name} already exists. Pass another name, or replace:true (the old model with its skeleton and motions goes to the Trash). For a new version of the same mesh use replace_model_file.`,
  badModelName: (p) => `Bad model name: ${p.name}. Use latin letters, digits, "_", "-" and "." (60 at most).`,
  modelFileBad: (p) => `Not a readable model file: ${p.file}. Expected .glb, .gltf, .fbx or .obj.`,
  modelFileFail: (p) => `The file was not opened: ${p.msg}`,
};
const POINTS = ['chin', 'wrist', 'elbow', 'knee', 'groin'];
const SIDES = ['front', 'q34', 'right', 'back', 'left', 'top', 'bottom'];
const SHOT_MODES = ['material', 'clay', 'wire'];

export function installMcp(c) {
  const { S, H } = c;
  let st = { enabled: false, running: false, activity: null };
  let lastCall = 0;

  // ── строка в левой колонке: включён ли доступ и что делает Claude ──
  const pill = $('#mcp-pill');
  function renderPill() {
    pill.hidden = !st.enabled;
    if (!st.enabled) return;
    const active = !!st.activity;
    const recent = Date.now() - lastCall < 5 * 60 * 1000;
    pill.className = 'mcp-pill ' + (st.error ? 'off' : active ? 'busy' : recent ? 'on' : 'idle');
    pill.querySelector('.txt').textContent = st.error ? t('mcp.pill.error', { port: st.port })
      : active ? t('mcp.pill.busy', { what: t('mcp.act.' + (ACT[st.activity] || 'look')) })
        : recent ? t('mcp.pill.connected') : t('mcp.pill.on');
    pill.title = t('mcp.pill.tip');
  }
  pill.addEventListener('click', () => c.openSettings('mcp'));
  setInterval(renderPill, 15000);

  // ── видимые действия ──
  function flash(node) {
    if (!node) return;
    node.scrollIntoView?.({ block: 'nearest' });
    node.classList.remove('mcp-flash');
    void node.offsetWidth;
    node.classList.add('mcp-flash');
    setTimeout(() => node.classList.remove('mcp-flash'), 1400);
  }
  async function press(btn, why) {
    if (!btn) throw new Error(why || 'The button is not on screen.');
    if (btn.disabled) throw new Error(why || 'The button is disabled.');
    flash(btn);
    await sleep(350);
    btn.click();
  }
  // Печать в поле: видно, как появляется текст; обработчики поля срабатывают как от клавиатуры.
  // Поле — элемент или селектор: форма может перерисоваться посреди набора
  // (разобрался лист референса), и дописывать надо уже в новое поле.
  async function typeInto(target, text) {
    let field = typeof target === 'string' ? $(target) : target;
    flash(field);
    field.focus();
    const steps = Math.min(text.length, 24);
    for (let i = 1; i <= steps; i++) {
      if (typeof target === 'string' && !field.isConnected) field = $(target) || field;
      field.value = text.slice(0, Math.round((text.length * i) / steps));
      field.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(18);
    }
    if (typeof target === 'string' && !field.isConnected && $(target)) {
      field = $(target);
      field.value = text;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (!steps) { field.value = ''; field.dispatchEvent(new Event('input', { bubbles: true })); }
    field.blur();
  }
  async function until(fn, ms, step = 250) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await sleep(step);
    }
    return null;
  }
  // Ошибка, показанная окном после отметки mark (тост): её текст — в ответ Claude.
  const errMark = () => document.querySelectorAll('.toast.err').length;
  const newErr = (mark) => (errMark() > mark ? [...document.querySelectorAll('.toast.err')].pop()?.textContent || 'error' : null);

  // ── что открыто и в каком состоянии ──
  const view = () => (S.libSel ? 'model' : S.sel ? 'task' : 'new_task_form');
  const genBusy = (tk) => ['queued', 'running', 'downloading'].includes(tk?.gen?.state ?? tk?.gen_state);
  function statusOf(tk) {
    const running = tk.running ?? tk.agent_state === 'running';
    if (running) return 'running';
    if (genBusy(tk)) return 'generating';
    if (tk.state === 'done') return 'done';
    if ((tk.gen?.state ?? tk.gen_state) === 'error') return 'error';
    if (tk.agent_state === 'waiting' || tk.agent?.session_id) return 'waiting';
    return 'new';
  }
  function stageOf(tk) {
    const stages = tk.pipe?.stages || [];
    if (!stages.length) return null;
    // Табло tools/pipe: pending · running · done · skipped.
    const active = stages.find((s) => s.state === 'running');
    const done = stages.filter((s) => s.state === 'done').map((s) => s.n);
    const cur = active || [...stages].reverse().find((s) => s.state === 'done' || s.state === 'skipped');
    return {
      current: cur ? { n: cur.n, name: STAGE_NAMES[cur.n] || String(cur.n), state: cur.state, note: cur.note || '' } : null,
      done, skipped: stages.filter((s) => s.state === 'skipped').map((s) => s.n),
    };
  }
  function waitingFor(tk) {
    const status = statusOf(tk);
    if (status === 'running' || status === 'generating' || status === 'done') return null;
    const stages = tk.pipe?.stages || [];
    if (stages.some((s) => s.n === 5 && s.state === 'done')) return 'delivered';
    const s0 = stages.find((s) => s.n === 0);
    if (tk.media?.spec && (!s0 || s0.state !== 'done')) return 'spec_approval';
    if (tk.agent?.session_id) return 'reply';
    return 'start';
  }
  function taskSummary(tk) {
    const out = (tk.media?.models || []).filter((m) => m.path.startsWith(`out/${tk.slug}/`)).map((m) => m.path);
    const last = tk.versions?.[tk.versions.length - 1];
    return {
      id: tk.id, name: tk.name, folder: tk.slug, status: statusOf(tk), waiting_for: waitingFor(tk),
      stage: stageOf(tk), spec: tk.media?.spec || null, outputs: out,
      versions: tk.versions?.length || 0, last_version: last ? { n: last.n, tris: last.tris, file: last.glb } : null,
      references: tk.refs || [],
      options: { modeler: tk.agent?.model, effort: tk.agent?.effort, critic: tk.agent?.critic, skip_spec_approval: tk.agent?.autoSpec === true },
      spent_usd: tk.spent_usd || 0, turn_started_at: tk.running ? tk.turn_started_at : null,
    };
  }
  function formSummary() {
    const d = S.draft;
    const g = d.route === 'generator' ? c.genMeta(d.gen.model) : null;
    return {
      route: d.route,
      ...(g ? {
        generator: {
          id: g.id, name: g.label, with_texture: !!d.gen.texture, detail: g.detail ? d.gen.detail ?? g.detail.def : null,
          detail_unit: g.detail?.unit || null, height_m: d.gen.height ?? S.meta.height.def, price_usd: c.genPrice(d),
        },
        ready: startProblems().length === 0,
        paid_button: 'Only the owner presses the paid button in the window. Tell the owner the form is ready and the price.',
      } : {}),
      name: d.name, brief: d.brief, references: [...d.uploads.map((u) => u.name), ...d.refPaths],
      modeler: d.agent.model, effort: d.agent.effort, critic: d.agent.critic, skip_spec_approval: d.agent.autoSpec === true,
      problems: startProblems(),
    };
  }
  function startProblems() {
    const d = S.draft;
    const out = [...c.blockers()];
    if (H.health?.blender?.bin === false) out.push('Blender not found (Settings ▸ Blender)');
    if (!d.name.trim()) out.push('no name');
    if (!(d.uploads.length + d.refPaths.length)) out.push('no reference image');
    const busy = S.tasks.find((x) => x.agent_state === 'running');
    if (busy) out.push(`another agent is running: ${busy.name} (${busy.id})`);
    if (animBusy) out.push(`the motion agent is running: ${animBusy.model}`);
    return out;
  }
  const busyTask = () => S.tasks.find((x) => x.agent_state === 'running') || null;
  // Агент движений — тоже агент: на приложение он один. Последний ответ
  // сервера держим здесь: startProblems — без ожидания.
  let animBusy = null;
  const refreshAnimBusy = async () => { animBusy = (await api('/anim-agents').catch(() => []))[0] || null; return animBusy; };
  async function mustBeFree() {
    await c.refreshTasks();
    const b = busyTask();
    if (b) throw new Error(`Another agent is running: ${b.name} (${b.id}). Wait for it first.`);
    if (await refreshAnimBusy()) throw new Error(`The motion agent is running for ${animBusy.model}. Wait (wait_for_animator) or stop it (stop_animator) first.`);
  }

  // ── «Анимации» готовой модели ──
  const A = c.animator;
  function animSummary() {
    if (!A.name) return null;
    const skel = A.stage === 'bound' ? A.bones.map((b) => b.name) : A.rbones.map((b) => b.name);
    return {
      model: A.name, stage: A.stage, bound: A.stage === 'bound', bones: skel.length,
      height_m: A.viewer.root ? +(A.localBox().max[1] - A.localBox().min[1]).toFixed(3) : null,
      motion: A.clip ? { id: A.clip.id, name: A.clip.name, frame: Math.round(A.frame) } : null,
      motions: A.clips.length,
      agent: A.agentJob ? { busy: true, motion: A.clips.find((x) => x.id === A.agentJob.clip)?.name || A.agentJob.clip, seconds: Math.round((Date.now() - A.agentJob.t0) / 1000), phase: A.agentJob.phase || 'working' } : { busy: false },
    };
  }
  // Открыть модель на вкладке «Анимации» и дождаться основы.
  async function openAnim(name) {
    if (name || !S.libSel) {
      if (!name) throw new Error('No finished model is open; pass `model`.');
      if (!S.library.some((x) => x.name === name)) await c.refreshLibrary();
      const m = S.library.find((x) => x.name === name) || S.library.find((x) => x.name.toLowerCase() === String(name).toLowerCase());
      if (!m) throw new Error(`Finished model not found: ${name}. Use list_models.`);
      if (S.libSel !== m.name) await c.selectLibrary(m.name);
    }
    if (S.libTab !== 'anim') { flash(document.querySelector('#panel .lib-tabs')); await c.setLibTab('anim'); }
    const ok = await until(() => A.name === S.libSel && A.st && !A.busy && A.viewer.root && A.st.base, 200000);
    if (!ok) throw new Error('The model did not open in "Animations": ' + ([...document.querySelectorAll('.toast.err')].pop()?.textContent || 'no answer from the app') + '.');
    return A;
  }
  function findMotion(ref) {
    if (!ref) { if (A.clip) return A.clip; throw new Error('No motion is open; pass `motion`. Use list_motions.'); }
    const r = String(ref).trim();
    const hit = A.clips.find((x) => x.id === r) || A.clips.find((x) => x.name === r) || A.clips.find((x) => x.name.toLowerCase() === r.toLowerCase());
    if (!hit) throw new Error(`Motion not found: ${ref}. Motions of ${A.name}: ${A.clips.map((x) => x.name).join(', ') || 'none'}.`);
    return hit;
  }
  function needBound() {
    if (A.stage !== 'bound') throw new Error(`${A.name} has no bound skeleton yet (stage: ${A.stage}). Use build_skeleton, then bind_skeleton.`);
  }
  async function openMotion(ref) {
    needBound();
    const m = findMotion(ref);
    if (A.clip !== m) {
      A.openClip(m.id);
      await sleep(60);
      flash(document.querySelector('#panel .clip-item.on'));
    }
    A.pause();
    return m;
  }
  function motionRow(m) {
    const k = (A.checks || []).find((x) => x.id === m.id);
    const pack = A.packs.find((p) => p.id === m.pack);
    return {
      id: m.id, name: m.name, pack: pack?.name || null, frames: m.frames, fps: m.fps, seconds: +(m.frames / m.fps).toFixed(2), loop: !!m.loop,
      keys: new Set(Object.values(m.keys).flatMap((ks) => ks.map((x) => x.f))).size,
      ...(k ? {
        mesh_stretch: k.stretch.edges ? { warning: true, ...k.stretch } : { warning: false },
        sole_lowest_m: k.sole ? { y: k.sole.low, frame: k.sole.frame } : null,
      } : {}),
    };
  }
  function skeletonReport() {
    const names = A.stage === 'bound' ? A.bones.map((b) => b.name) : A.rbones.map((b) => b.name);
    const bad = (A.checks || []).filter((x) => x.stretch?.edges);
    return {
      ...animSummary(), bone_names: names,
      // Точки прежнего скелета: с ними же он соберётся заново на том же месте.
      ...(A.st.rig?.type === 'human' && A.st.rig.markers ? { points: Object.fromEntries(Object.entries(A.st.rig.markers).map(([k, p]) => [k, p.map((x) => +x.toFixed(4))])) } : {}), bind_report: A.stage === 'bound' ? A.st.report : null,
      stretch_warnings: bad.map((x) => ({ motion: x.name, ...x.stretch })),
    };
  }
  // Камера и вид кадра — общие для снимков анимации. Проверяем до съёмки.
  function shotOptions({ view: side, orbit, focus, width, height, mode, backfaces }) {
    if (side != null && !SIDES.includes(side)) throw new Error(`view must be one of: ${SIDES.join(', ')}.`);
    if (orbit != null && !(Number.isFinite(orbit.yaw ?? 0) && Number.isFinite(orbit.pitch ?? 0))) throw new Error('orbit must be {yaw, pitch} in degrees.');
    if (orbit != null && side != null) throw new Error('Pass view or orbit, not both.');
    if (mode != null && !SHOT_MODES.includes(mode)) throw new Error(`mode must be one of: ${SHOT_MODES.join(', ')}.`);
    if (backfaces != null && backfaces !== 'magenta') throw new Error('backfaces must be "magenta".');
    for (const [k, v] of [['width', width], ['height', height]]) if (v != null && !(Number.isInteger(v) && v >= 64 && v <= 2048)) throw new Error(`${k} must be an integer 64–2048.`);
    if (focus != null) {
      if (!focus.bone === !focus.box) throw new Error('focus must have exactly one of bone or box.');
      if (focus.bone && !A.bone(focus.bone)) throw new Error(`No bone ${focus.bone}. Bones: ${A.bones.map((x) => x.name).join(', ')}.`);
      const v3 = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
      if (focus.box && !(v3(focus.box.min) && v3(focus.box.max) && focus.box.min.every((x, i) => x < focus.box.max[i]))) throw new Error('focus.box must be {min:[x,y,z], max:[x,y,z]} in metres, min below max.');
      if (focus.margin != null && !(focus.margin >= 0 && focus.margin <= 10)) throw new Error('focus.margin must be 0–10 metres.');
    }
    return {
      view: side ?? null, orbit: orbit ? { yaw: orbit.yaw ?? 0, pitch: orbit.pitch ?? 0 } : null,
      mode: mode || (c.viewer.hasTexture() ? 'material' : SHOT_MODES.includes(c.viewer.mode) ? c.viewer.mode : 'material'),
      backfaces: backfaces === 'magenta', margin: focus?.margin ?? 0,
    };
  }
  // Что взять в кадр: место вокруг начала кости (размер — от роста), коробку в
  // метрах модели или всю модель (null) — в позе, что стоит сейчас.
  function focusBox(focus) {
    if (!focus) return null;
    if (focus.bone) {
      const p = A.bone(focus.bone).getWorldPosition(new THREE.Vector3());
      const r = (A.localBox().max[1] - A.localBox().min[1]) * 0.09;
      return new THREE.Box3(p.clone().subScalar(r), p.clone().addScalar(r));
    }
    const root = c.viewer.root;
    const box = new THREE.Box3();
    for (let i = 0; i < 8; i++) box.expandByPoint(root.localToWorld(new THREE.Vector3(...[0, 1, 2].map((k) => (i & (1 << k) ? focus.box.max[k] : focus.box.min[k])))));
    return box;
  }
  // Окно поворачивается туда же — владелец видит, на что смотрит Claude.
  function lookFrom(o) {
    if (o.view) c.viewer.setView(o.view);
    else if (o.orbit) {
      const [y, p] = [o.orbit.yaw, o.orbit.pitch].map(THREE.MathUtils.degToRad);
      c.viewer.setViewDirection(new THREE.Vector3(Math.sin(y) * Math.cos(p), Math.sin(p), Math.cos(y) * Math.cos(p)));
    }
  }
  // Кадр модели; кости поверх — по просьбе.
  function animShot(o, { bones = false } = {}) {
    const g = A.group.visible;
    const h = A.tc.getHelper();
    const hv = h.visible;
    A.group.visible = bones;
    h.visible = false;
    try { return c.viewer.frame({ ...o, before: () => A.update() }); } finally { A.group.visible = g; h.visible = hv; }
  }
  // Крашеная модель — крашеной и в окне.
  function showPaint() { if (c.viewer.hasTexture() && c.viewer.mode !== 'material') c.setViewMode('material'); }
  // Ответ команд открытия: как у open_animation, плюс что за файл.
  async function openedReport(name, extra = {}) {
    await openAnim(name);
    showPaint();
    if (A.stage === 'bound') await A.recheck();
    const f = await api(`/library/${encodeURIComponent(name)}/facts`);
    return {
      ...skeletonReport(), packs: A.packs.map((p) => p.name), motion_list: A.clips.map(motionRow),
      has_texture: f.has_texture, materials: f.materials, has_skeleton: A.stage === 'bound' || A.rbones.length > 0, has_motions: A.clips.length > 0, ...extra,
    };
  }
  // Агент ставит ключи этой модели — подменять её под ним нельзя.
  async function notAnimated(name) {
    const b = await refreshAnimBusy();
    if (b && b.model === name) throw new Error('The motion agent is working on this model. Wait (wait_for_animator) or stop it first.');
  }
  // Окно держит модель открытой: закрыть и открыть заново — файлы другие.
  async function reopen(name) {
    if (A.name === name) A.close();
    await c.refreshLibrary();
    await c.selectLibrary(name);
  }

  async function findTask(ref, { required = true } = {}) {
    if (!ref) {
      if (S.sel && S.task) return S.task;
      if (required) throw new Error('No task is open in the window; pass `task`.');
      return null;
    }
    const r = String(ref).trim();
    const match = () => S.tasks.find((x) => x.id === r || x.slug === r || x.name.toLowerCase() === r.toLowerCase());
    let tk = match();
    if (!tk) { await c.refreshTasks(); tk = match(); }
    if (!tk) throw new Error(`Task not found: ${r}. Use list_tasks.`);
    return tk;
  }
  async function openTask(tk) {
    if (S.sel !== tk.id) {
      flash(document.querySelector('#tasks .item.sel'));
      await c.selectTask(tk.id);
      flash(document.querySelector('#tasks .item.sel'));
    }
    // Свежее состояние перед действием: опрос окна идёт раз в 1,5 с, а ход мог только что кончиться.
    await c.refreshTask(!S.task || S.task.id !== tk.id);
    return S.task;
  }
  const fresh = async (id) => api(`/tasks/${id}`);

  async function messages(id, after = 0, limit = 30) {
    const ev = await api(`/tasks/${id}/events?after=${after}`);
    const list = [];
    ev.events.forEach((e, i) => {
      if (e.kind === 'tool') return;
      const txt = c.evText(e);
      if (!txt && !e.marks) return;
      list.push({ i: after + i, kind: e.kind === 'text' ? 'agent' : e.kind, text: txt });
    });
    return { messages: list.slice(-limit), next_cursor: ev.total };
  }
  async function currentAction(id, total) {
    const ev = await api(`/tasks/${id}/events?after=${Math.max(0, total - 40)}`);
    for (let i = ev.events.length - 1; i >= 0; i--) {
      const e = ev.events[i];
      if (e.kind === 'tool') return c.toolText(e);
      if (e.kind === 'text') return e.text.split('\n')[0].slice(0, 160);
      if (e.kind === 'user') break;
    }
    return null;
  }

  function pickModel(v, { critic = false } = {}) {
    if (v == null) return undefined;
    const s = String(v).trim().toLowerCase();
    if (critic && s === 'off') return 'off';
    if (FAMILIES.includes(s)) {
      if (!critic && s === 'haiku') throw new Error('Haiku cannot be the modeler (it does not support auto permission mode). Use opus, sonnet or fable.');
      return s;
    }
    const known = (S.meta.models || []).find((m) => m.id === s && (critic || m.modeler));
    if (known) return known.id;
    if (/^claude-[a-z0-9.-]{3,60}$/.test(s) && (critic || !s.includes('haiku'))) return s;
    throw new Error(`Unknown model: ${v}. Use ${critic ? 'opus, sonnet, haiku, fable, an exact id or "off"' : 'opus, sonnet, fable or an exact id'}.`);
  }

  // ── сами инструменты ──
  const tools = {
    async get_state() {
      const busy = busyTask();
      let bl = null;
      try { bl = await api('/blender'); } catch { /* сервер перезапускается */ }
      return {
        app_version: S.meta?.version,
        view: view(),
        settings_open: !$('#modal').hidden,
        task: S.sel && S.task ? taskSummary(S.task) : null,
        model: S.libSel ? { name: S.libSel, shown: S.shown, tab: S.libTab } : null,
        animation: S.libSel && S.libTab === 'anim' ? animSummary() : null,
        busy_animator: await refreshAnimBusy(),
        form: view() === 'new_task_form' ? formSummary() : null,
        shown_in_viewport: S.shown,
        busy_task: busy ? { id: busy.id, name: busy.name } : null,
        blender: { found: H.health?.blender?.bin !== false, running: !!bl?.online, file: bl?.file || null },
        setup_problems: c.blockers(),
      };
    },

    async list_tasks() {
      await c.refreshTasks();
      return S.tasks.map((x) => ({ id: x.id, name: x.name, folder: x.slug, status: statusOf(x), route: x.route, spent_usd: x.spent_usd }));
    },

    async list_models() {
      await c.refreshLibrary();
      return S.library.map((m) => ({ name: m.name, files: m.files.map((f) => base(f.path)), has_blend: !!m.blend }));
    },

    async open_task({ task }) {
      const tk = await openTask(await findTask(task));
      return taskSummary(tk);
    },

    async open_model({ name }) {
      await c.refreshLibrary();
      const m = S.library.find((x) => x.name === name) || S.library.find((x) => x.name.toLowerCase() === String(name).toLowerCase());
      if (!m) throw new Error(`Finished model not found: ${name}. Use list_models.`);
      await c.selectLibrary(m.name);
      flash(document.querySelector('#library .item.sel'));
      return { name: m.name, shown: S.shown, files: m.files.map((f) => base(f.path)) };
    },

    async new_task({ name }) {
      if (!String(name || '').trim()) throw new Error('name is required.');
      await press($('#new-task'));
      await sleep(150);
      S.draft = c.freshDraft();
      S.draft.route = 'script';
      c.renderPanel();
      await typeInto('#f-name', String(name).trim());
      return formSummary();
    },

    async fill_task_form(a) {
      if (view() !== 'new_task_form') throw new Error('The "New model" form is not open. Call new_task first.');
      const d = S.draft;
      const agent = {};
      if (a.modeler != null) agent.model = pickModel(a.modeler);
      if (a.critic != null) agent.critic = pickModel(a.critic, { critic: true });
      if (a.effort != null) {
        if (!['medium', 'high', 'max'].includes(a.effort)) throw new Error('effort must be medium, high or max.');
        agent.effort = a.effort;
      }
      if (a.skip_spec_approval != null) agent.autoSpec = a.skip_spec_approval === true;
      // Генератор: всё, кроме платной кнопки. Поля генератора без route — тоже он.
      const genFields = ['generator', 'with_texture', 'detail', 'height_m'].filter((k) => a[k] != null);
      if (a.route != null && !['script', 'generator'].includes(a.route)) throw new Error('route must be "script" or "generator".');
      if (a.route === 'script' && genFields.length) throw new Error(`${genFields.join(', ')}: only for route "generator".`);
      const route = a.route || (genFields.length ? 'generator' : d.route);
      const gen = {};
      if (route === 'generator') {
        let meta = c.genMeta(d.gen.model);
        if (a.generator != null) {
          const q = String(a.generator).trim().toLowerCase();
          meta = S.meta.generators.find((g) => g.id.toLowerCase() === q || g.label.toLowerCase() === q) || S.meta.generators.find((g) => q.length > 3 && g.label.toLowerCase().startsWith(q));
          if (!meta) throw new Error(`Unknown generator: ${a.generator}. Use: ${S.meta.generators.map((g) => g.label).join(', ')}.`);
          if (meta.id !== d.gen.model) Object.assign(gen, { model: meta.id, detail: null });
        }
        if (a.with_texture != null) gen.texture = a.with_texture === true;
        if (a.detail != null) {
          if (!meta.detail) throw new Error(`${meta.label} has no detail setting.`);
          const n = Math.round(Number(a.detail));
          if (!(n >= meta.detail.min && n <= meta.detail.max)) throw new Error(`detail for ${meta.label} must be ${meta.detail.min}–${meta.detail.max} (${meta.detail.unit}).`);
          gen.detail = n;
        }
        if (a.height_m != null) {
          const n = Number(a.height_m);
          if (!(n >= S.meta.height.min && n <= S.meta.height.max)) throw new Error(`height_m must be ${S.meta.height.min}–${S.meta.height.max}.`);
          gen.height = n;
        }
      }
      if (d.route !== route || Object.keys(gen).length) {
        d.route = route;
        Object.assign(d.gen, gen);
        c.renderPanel();
        flash(document.querySelector('#panel .gens') || $('#f-start'));
      }
      if (a.name != null) await typeInto('#f-name', String(a.name));
      if (a.brief != null) await typeInto('#f-brief', String(a.brief));
      if (Object.keys(agent).length) {
        Object.assign(d.agent, agent);
        c.renderPanel();
        flash($('#f-agents'));
      }
      return formSummary();
    },

    async add_references({ files, replace }) {
      if (view() === 'new_task_form') {
        const d = S.draft;
        if (replace) { d.uploads = []; d.refPaths = []; }
        d.uploads.push(...files);
        if (!d.name) d.name = files[0].name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
        c.renderPanel();
        flash(document.querySelector('#panel .refs'));
        return formSummary();
      }
      if (view() === 'task' && S.task) {
        const tk = await api(`/tasks/${S.task.id}/refs`, { method: 'POST', body: { uploads: files } });
        await c.refreshTask(true);
        flash(document.querySelector('#panel .refs-mini'));
        return { task: tk.id, added: tk.added, references: tk.refs };
      }
      throw new Error('Open the "New model" form (new_task) or a task (open_task) first.');
    },

    async start_task() {
      if (view() !== 'new_task_form') throw new Error('The "New model" form is not open. Call new_task first.');
      // Платную кнопку нажимает только владелец.
      if (S.draft.route === 'generator') {
        throw new Error(`The route is "generator": the paid button ($${c.genPrice(S.draft).toFixed(2)}) is pressed only by the owner in the window. Tell the owner the form is ready, then wait for the task with list_tasks.`);
      }
      await refreshAnimBusy();
      c.renderPanel();
      const problems = startProblems();
      if (problems.length) throw new Error('Cannot start: ' + problems.join('; ') + '.');
      const before = new Set(S.tasks.map((x) => x.id));
      const mark = errMark();
      await press($('#f-start'));
      const ok = await until(() => (S.sel && !before.has(S.sel) ? S.sel : null) || (newErr(mark) ? 'failed' : null), 40000);
      if (!ok || ok === 'failed') throw new Error('Start failed: ' + (newErr(mark) || 'no answer from the app') + '.');
      await c.refreshTask(true);
      return taskSummary(S.task);
    },

    async send_message({ task, text }) {
      const msg = String(text || '').trim();
      if (!msg) throw new Error('text is required.');
      const tk = await openTask(await findTask(task));
      if (tk.state === 'done') throw new Error('The task is done. The owner can reopen it in the window ("Back to work").');
      if (tk.running) throw new Error('The agent is working. Wait (wait_for_task) or stop it (stop_task) first.');
      await mustBeFree();
      await typeInto('#msg', msg);
      const mark = errMark();
      await press($('#chat-send') || $('#chat-start'));
      const ok = await until(async () => { await c.refreshTask(); return S.task?.running ? true : newErr(mark) ? 'failed' : null; }, 20000, 700);
      if (ok !== true) throw new Error('Not sent: ' + (newErr(mark) || 'the agent did not start') + '.');
      return taskSummary(S.task);
    },

    async approve_spec({ task }) {
      const tk = await openTask(await findTask(task));
      if (tk.running) throw new Error('The agent is working. Wait (wait_for_task) first.');
      await mustBeFree();
      const mark = errMark();
      await press($('#q-ok'), 'No "ok" button: the agent has not shown anything to approve yet.');
      const ok = await until(async () => { await c.refreshTask(); return S.task?.running ? true : newErr(mark) ? 'failed' : null; }, 20000, 700);
      if (ok !== true) throw new Error('Not sent: ' + (newErr(mark) || 'the agent did not start') + '.');
      return taskSummary(S.task);
    },

    async stop_task({ task }) {
      const tk = await openTask(await findTask(task));
      if (!tk.running) return { stopped: false, reason: 'The agent is not running.', task: taskSummary(tk) };
      await press($('#chat-stop'));
      await until(async () => { await c.refreshTask(); return !S.task?.running; }, 20000, 700);
      return { stopped: !S.task?.running, task: taskSummary(S.task) };
    },

    async wait_for_task({ task, timeout_s = 60, after }) {
      const id = (await findTask(task)).id;
      const end = Date.now() + Math.min(120, Math.max(1, timeout_s)) * 1000;
      let tk = await fresh(id);
      while ((tk.running || genBusy(tk)) && Date.now() < end) {
        await sleep(1500);
        tk = await fresh(id);
      }
      const finished = !tk.running && !genBusy(tk);
      const ev = await api(`/tasks/${id}/events?after=0`).then((r) => r.total);
      const from = Number.isInteger(after) ? after : Math.max(0, ev - 10);
      const msgs = await messages(id, from, 30);
      return {
        finished,
        ...taskSummary(tk),
        elapsed_s: tk.running && tk.turn_started_at ? Math.round(Date.now() / 1000 - tk.turn_started_at) : null,
        current_action: tk.running ? await currentAction(id, ev) : null,
        new_messages: msgs.messages,
        next_cursor: msgs.next_cursor,
      };
    },

    async get_messages({ task, after = 0, limit = 30 }) {
      const tk = await findTask(task);
      return { task: tk.id, ...(await messages(tk.id, Math.max(0, after | 0), Math.min(100, Math.max(1, limit | 0)))) };
    },

    async get_spec({ task }) {
      const tk = await fresh((await findTask(task)).id);
      if (!tk.media?.spec) return { task: tk.id, spec: null, note: 'No spec yet: the agent writes it at stage 0.' };
      const text = await fetch(fileUrl(tk.media.spec)).then((r) => r.text());
      return { task: tk.id, path: tk.media.spec, spec: text };
    },

    async screenshot_viewport({ view: side, mode }) {
      if (!c.viewer.root || !S.shown) throw new Error('No model is shown. Open a task that has a model, or a finished model.');
      if (mode) {
        if (!['material', 'clay', 'wire', 'normals'].includes(mode)) throw new Error('mode must be material, clay, wire or normals.');
        flash(document.querySelector(`#view-mode button[data-mode="${mode}"]`));
        c.setViewMode(mode);
      } else showPaint();
      if (side) {
        if (!SIDES.includes(side)) throw new Error(`view must be one of: ${SIDES.join(', ')}.`);
        c.viewer.setView(side);
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { image: c.viewer.shot([]), info: { shown: S.shown, version: S.shownVersion, view: side || 'current', mode: mode || c.viewer.mode } };
    },

    async export_prepare({ task, model, file, format }) {
      let out;
      if (model || (!task && S.libSel)) {
        await c.refreshLibrary();
        const name = model || S.libSel;
        const m = S.library.find((x) => x.name === name);
        if (!m) throw new Error(`Finished model not found: ${name}. Use list_models.`);
        if (S.libSel !== m.name) await c.selectLibrary(m.name);
        const f = file ? m.files.find((x) => base(x.path) === file) : c.libMain(m);
        if (!f) throw new Error(`No file ${file} in ${m.name}: ${m.files.map((x) => base(x.path)).join(', ')}.`);
        if (!/\.(glb|gltf|fbx|obj)$/i.test(f.path)) throw new Error(`Not a model file: ${base(f.path)}.`);
        out = { path: f.path, name: m.name, face: m.name };
      } else {
        const tk = await openTask(await findTask(task));
        const models = (tk.media?.models || []).filter((m) => m.path.startsWith(`out/${tk.slug}/`));
        const pick = (file && models.find((m) => base(m.path) === file))
          || models.find((m) => base(m.path) === `${tk.slug}.glb`)
          || models.find((m) => !m.path.includes('/gen_')) || models[0];
        const ver = tk.versions?.[tk.versions.length - 1];
        const src = pick?.path || ver?.glb;
        if (!src) throw new Error('The task has no model yet.');
        out = { path: src, name: tk.slug, face: null };
      }
      toast(t('mcp.exporting', { fmt: String(format).toUpperCase(), name: out.name }));
      flash(document.querySelector('#model-bar .bar-dl button'));
      return out;
    },

    // ── анимации ──
    async open_animation({ model }) {
      await openAnim(model);
      return openedReport(A.name);
    },

    // ── модель с диска, без окна выбора файла ──
    async open_model_file({ path, name, replace }) {
      if (replace === true && name) await notAnimated(name);
      toast(t('mcp.opening', { name: base(path) }));
      const r = await api('/files/open', { method: 'POST', body: { path, name, replace: replace === true } });
      let note = null;
      if (r.file_has_skeleton) {
        // Скелет и движения внутри файла — станут скелетом и движениями студии.
        try {
          const data = await c.restoreData(r.name);
          if (data) await api('/files/restore', { method: 'POST', body: { model: r.name, restore: data } });
          else note = 'The skeleton in the file was not recognised; the model itself is opened.';
        } catch (e) { note = `The skeleton in the file could not be taken (${e.code || e.message}); the model itself is opened.`; }
      }
      await reopen(r.name);
      return openedReport(r.name, { file: path, ...(r.replaced ? { replaced: 'The previous model is in the Trash.' } : {}), ...(note ? { note } : {}) });
    },

    async open_from_painter({ data, file, source, name, replace }) {
      if (replace === true && name) await notAnimated(name);
      const res = await c.openPaintBytes(fromBase64(data), { file, source, name, replace: replace === true });
      await reopen(res.name);
      const other = !name && res.name !== file.replace(/\.3dpaint$/i, '').replace(/[^\w.-]+/g, '_').replace(/^[._]+/, '').slice(0, 60);
      return openedReport(res.name, {
        file: source, remembered_project: source,
        ...(res.rebound ? { note: 'This project was already open as this model: the paint is updated, its skeleton and motions stay.' }
          : other ? { note: `The name of the file is taken by another model, so this one is called ${res.name}.` } : {}),
      });
    },

    async replace_model_file({ model, path, data, file }) {
      await c.refreshLibrary();
      const m = model ? S.library.find((x) => x.name === model) || S.library.find((x) => x.name.toLowerCase() === String(model).toLowerCase()) : S.library.find((x) => x.name === S.libSel);
      if (!m) throw new Error(model ? `Finished model not found: ${model}. Use list_models.` : 'No finished model is open; pass `model`.');
      await notAnimated(m.name);
      if (A.name === m.name) await A.flushClip();
      toast(t('mcp.opening', { name: base(path) }));
      let r;
      try {
        r = data ? await c.openPaintBytes(fromBase64(data), { file, source: path, into: m.name })
          : await api('/files/replace', { method: 'POST', body: { model: m.name, path } });
      } catch (e) {
        if (e.code !== 'meshDiffers') throw e;
        throw new Error(`Not replaced, nothing changed: the file has a different mesh than ${m.name}. ${JSON.stringify(e.params?.diff || {})}`);
      }
      await reopen(m.name);
      return openedReport(m.name, { file: path, same_mesh: true, kept: r.kept, previous_file: r.previous });
    },

    async build_skeleton({ model, points, pixels, replace }) {
      await openAnim(model);
      if (await refreshAnimBusy()) throw new Error('The motion agent is running. Wait (wait_for_animator) or stop it first.');
      if (!points === !pixels) throw new Error('Pass exactly one of `points` (model coordinates, metres) or `pixels` (of a front screenshot_viewport picture).');
      const src = points || pixels;
      for (const k of POINTS) {
        const v = src[k];
        const okLen = pixels ? v?.length === 2 : v?.length === 2 || v?.length === 3;
        if (!Array.isArray(v) || !okLen || !v.every(Number.isFinite)) throw new Error(`${k}: expected ${pixels ? '[x, y] in pixels' : '[x, y] or [x, y, z] in metres'}.`);
      }
      if ((A.rbones.length || A.st.skin) && replace !== true) {
        throw new Error(`${A.name} already has a skeleton (${A.rbones.length || A.bones.length} bones). Pass replace:true to build it again: motions stay, the binding is recalculated.`);
      }
      // Пять точек проверяем до того, как трогать прежний скелет.
      A.closeClip(false);
      A.editing = true;
      await A.show();
      c.viewer.setView('front');
      await sleep(80);
      const box = A.localBox();
      const found = {};
      const back = async (msg) => { A.editing = false; A.fromRig(); await A.show(); A.onChange(); throw new Error(msg); };
      for (const k of POINTS) {
        let p = src[k];
        if (pixels) {
          // Пиксели снимка screenshot_viewport: он не шире 1400 точек, окно — в своих.
          const el = c.viewer.renderer.domElement;
          const r = el.getBoundingClientRect();
          const w = Math.round(el.width * Math.min(1, 1400 / el.width));
          p = A.inside({ clientX: r.left + (p[0] / w) * r.width, clientY: r.top + (p[1] / w) * r.width });
          if (!p) await back(`${k}: there is no model under pixel ${src[k].join(', ')}. Take screenshot_viewport {view:"front"} and pick pixels on it.`);
        } else {
          if ([0, 1].some((i) => p[i] < box.min[i] - 0.02 || p[i] > box.max[i] + 0.02)) await back(`${k}: ${p.join(', ')} is outside the model: x ${box.min[0].toFixed(2)}…${box.max[0].toFixed(2)}, y ${box.min[1].toFixed(2)}…${box.max[1].toFixed(2)}.`);
          p = p.length === 3 ? [...p] : A.insideAt(p[0], p[1]);
          if (!p) await back(`${k}: there is no model at x ${src[k][0]}, y ${src[k][1]} seen from the front.`);
        }
        found[k] = p;
      }
      if (!(found.chin[1] > found.groin[1] && found.groin[1] > found.knee[1] && found.chin[1] > found.elbow[1])) await back('The points do not look like a standing person: chin must be above groin and elbow, groin above knee.');
      // Прежний скелет мог быть выправлен руками: движения записаны под него.
      const old = A.clips.length ? structuredClone(A.st.rig?.joints || {}) : {};
      A.way = 'points';
      await A.clearSkeleton(false);
      for (const k of POINTS) { await A.setPoint(k, found[k]); await sleep(250); }
      if (!A.st?.rig) throw new Error('The skeleton was not saved.');
      const now = A.st.rig.joints || {};
      const moved = Object.keys(old).filter((k) => now[k] && !/finger|thumb|handEnd/i.test(k)).map((k) => [k, Math.hypot(...old[k].map((v, i) => v - now[k][i]))]).sort((x, y) => y[1] - x[1])[0];
      const shifted = moved && moved[1] > 0.02 ? `The new skeleton differs from the previous one (joint ${moved[0]} moved ${(moved[1] * 100).toFixed(0)} cm): existing motions keep their keys but their poses will look different. Check them with motion_sheet after bind_skeleton.` : null;
      return { ...skeletonReport(), ...(shifted ? { warning: shifted } : {}), points: Object.fromEntries(POINTS.map((k) => [k, found[k].map((x) => +x.toFixed(4))])), next: 'bind_skeleton' };
    },

    async bind_skeleton({ model }) {
      await openAnim(model);
      if (await refreshAnimBusy()) throw new Error('The motion agent is running. Wait (wait_for_animator) or stop it first.');
      if (!A.st.rig) throw new Error('No skeleton yet. Use build_skeleton first.');
      const mark = errMark();
      flash([...document.querySelectorAll('#panel .btn.primary')][0]);
      await A.bind();
      if (A.stage !== 'bound') throw new Error('Not bound: ' + (newErr(mark) || 'no answer from Blender') + '.');
      return skeletonReport();
    },

    async bend_check({ model, amount = 1, view: side, ...rest }) {
      await openAnim(model);
      needBound();
      const o = shotOptions({ ...rest, view: side ?? (rest.orbit ? undefined : 'q34') });
      showPaint();
      const k = Math.min(1, Math.max(0, Number(amount)));
      if (A.clip) A.closeClip();
      A.setBend(k);
      A.onChange();
      await sleep(80);
      lookFrom(o);
      const cv = animShot({ ...o, box: focusBox(rest.focus), width: rest.width ?? 1000, height: rest.height ?? 1000 });
      return { image: cv.toDataURL('image/png'), info: { model: A.name, amount: k, view: o.orbit || o.view, mode: o.mode } };
    },

    async list_motions({ model }) {
      await openAnim(model);
      if (A.stage === 'bound') await A.recheck();
      return { model: A.name, stage: A.stage, packs: A.packs.map((p) => p.name), motions: A.clips.map(motionRow) };
    },

    async create_motion({ model, name, pack, frames = 30, fps = 30, loop = true }) {
      await openAnim(model);
      needBound();
      const nm = String(name || '').trim();
      if (!nm) throw new Error('name is required.');
      if (A.clips.some((x) => x.name.toLowerCase() === nm.toLowerCase())) throw new Error(`A motion named "${nm}" already exists.`);
      if (!Number.isInteger(frames) || frames < 2 || frames > 2000) throw new Error('frames must be an integer 2–2000.');
      if (![24, 30, 60].includes(fps)) throw new Error('fps must be 24, 30 or 60.');
      let p = pack ? A.packs.find((x) => x.name.toLowerCase() === String(pack).trim().toLowerCase()) : A.packs[0];
      if (!p) { p = await A.newPack(); if (pack) { p.name = String(pack).trim(); await A.savePacks(); } }
      const m = await A.addClip(p.id, { name: nm.slice(0, 60), frames, fps, loop: loop !== false });
      await A.flushClip();
      flash(document.querySelector('#panel .clip-item.on'));
      return motionRow(m);
    },

    async delete_motion({ model, motion, confirm }) {
      if (confirm !== true) throw new Error('Pass confirm:true to delete a motion.');
      if (!motion) throw new Error('motion is required.');
      await openAnim(model);
      const m = await openMotion(motion);
      if (A.agentJob?.clip === m.id) throw new Error('The agent is working on this motion. Stop it first.');
      flash(document.querySelector('#panel .anim-clip .btn.danger'));
      await sleep(350);
      await A.removeClip(false);
      return { deleted: m.id, name: m.name, motions_left: A.clips.map((x) => x.name) };
    },

    async ask_animator({ model, motion, text, agent_model }) {
      const msg = String(text || '').trim();
      if (!msg) throw new Error('text is required.');
      if (msg.length > 8000) throw new Error('text is too long (8000 characters at most).');
      await openAnim(model);
      await mustBeFree();
      const m = await openMotion(motion);
      if (agent_model != null) A.agentModel = pickModel(agent_model, { critic: true });
      if (!A.agentOpen) await A.openAgent();
      await sleep(120);
      await typeInto(A.agentCard.querySelector('textarea'), msg);
      const mark = errMark();
      flash(A.agentCard.querySelector('.btn.primary'));
      const job = await A.sendAgent(msg);
      if (!job) throw new Error('Not sent: ' + (newErr(mark) || 'the agent did not start') + '.');
      return { started: true, model: A.name, motion: m.name, next: 'wait_for_animator' };
    },

    async wait_for_animator({ timeout_s = 60 }) {
      const end = Date.now() + Math.min(120, Math.max(1, timeout_s)) * 1000;
      if (!A.agentJob && !A.agentLast) {
        const b = await refreshAnimBusy();
        if (!b) throw new Error('The motion agent is not running.');
        await openAnim(b.model);
      }
      while (A.agentJob && Date.now() < end) await sleep(500);
      if (A.agentJob) return { finished: false, ...animSummary() };
      const r = A.agentLast;
      if (!r) return { finished: !(await refreshAnimBusy()), note: 'The agent works on a model that is not open; call open_animation.' };
      if (r.state === 'done' && A.stage === 'bound') await A.recheck();
      const m = A.clips.find((x) => x.id === r.clip);
      return {
        finished: true, ok: r.state === 'done', reply: r.reply || null, error: r.error ? errText(r.error) : null,
        joins: (r.joins || []).map((j) => ({ frame: j.frame, same_pose_as: j.motion, at_frame: j.at })), hips_moved_cm: r.lift || 0,
        self_check: r.selfCheck || null,
        motion: m ? motionRow(m) : null,
      };
    },

    async stop_animator() {
      if (!A.agentJob) {
        const b = await refreshAnimBusy();
        if (!b) return { stopped: false, reason: 'The motion agent is not running.' };
        await openAnim(b.model);
        await until(() => A.agentJob, 5000);
      }
      const job = A.agentJob;
      if (!job) return { stopped: false, reason: 'The motion agent has just finished.' };
      flash(A.agentCard.querySelector('.link-btn'));
      await A.api(`/agent/${job.id}/stop`, { method: 'POST' });
      await until(() => A.agentJob !== job, 20000);
      return { stopped: A.agentJob !== job, ...animSummary() };
    },

    async get_motion_messages({ model, motion, limit = 30 }) {
      await openAnim(model);
      const m = findMotion(motion);
      const log = await A.api(`/chat/${m.id}`);
      return {
        motion: m.name,
        messages: log.slice(-Math.min(60, Math.max(1, limit | 0))).map((x) => ({
          role: x.role, text: x.role === 'error' ? errText({ code: x.code, params: x.params, error: x.text }) : x.text,
          ...(x.joins ? { joins: x.joins } : {}), ...(x.lift ? { hips_moved_cm: x.lift } : {}), ...(x.selfCheck ? { self_check: x.selfCheck } : {}),
        })),
      };
    },

    async screenshot_motion({ model, motion, frame = 0, bones = false, ...rest }) {
      await openAnim(model);
      const m = await openMotion(motion);
      const o = shotOptions(rest);
      if (!(frame >= 0 && frame <= m.frames)) throw new Error(`frame must be 0–${m.frames}.`);
      showPaint();
      A.setFrame(frame);
      lookFrom(o);
      await sleep(80);
      const [w, h] = [rest.width ?? 1000, rest.height ?? 1000];
      const cv = animShot({ ...o, box: focusBox(rest.focus), width: w, height: h }, { bones: bones === true });
      return { image: cv.toDataURL('image/png'), info: { model: A.name, motion: m.name, frame, of: m.frames, view: o.orbit || o.view || 'current', focus: rest.focus?.bone || (rest.focus ? 'box' : null), mode: o.mode, backfaces: rest.backfaces || null, size: [w, h] } };
    },

    async motion_sheet({ model, motion, frames, views, ...rest }) {
      await openAnim(model);
      const m = await openMotion(motion);
      const fs = Array.isArray(frames) && frames.length ? frames.map(Number) : [...new Set([0, 1, 2, 3, 4, 5].map((i) => Math.round((m.frames * i) / (m.loop ? 6 : 5))))];
      if (fs.length > 24 || fs.some((f) => !(f >= 0 && f <= m.frames))) throw new Error(`frames: up to 24 numbers 0–${m.frames}.`);
      if (rest.orbit && views) throw new Error('Pass views or orbit, not both.');
      const vs = rest.orbit ? ['orbit'] : Array.isArray(views) && views.length ? views : ['front', 'right', 'back'];
      if (vs.length > 6 || (!rest.orbit && vs.some((v) => !SIDES.includes(v)))) throw new Error(`views: up to 6 of ${SIDES.join(', ')}.`);
      const o = shotOptions(rest);
      showPaint();
      const was = A.frame;
      const pad = 22;
      // Весь лист — не больше width × height (по умолчанию 1560 в ширину):
      // много кадров — клетки переносятся на следующую строку того же вида.
      const W = rest.width ?? 1560, H = rest.height ?? 2048;
      let best = null;
      for (let cols = 1; cols <= fs.length; cols++) {
        const rows = Math.ceil(fs.length / cols) * vs.length;
        const cell = Math.floor(Math.min(W / cols, H / rows - pad, rest.width ? 1024 : 420));
        if (!best || cell > best.cell || (cell === best.cell && cols > best.cols)) best = { cell, cols, rows };
      }
      const { cell, cols, rows } = best;
      if (cell < 48) throw new Error('Too many frames and views for this size: raise width and height, or take fewer.');
      // Камера — одна на весь ряд: по кадрам видно, как тело сдвигается.
      const box = rest.focus ? null : new THREE.Box3();
      if (box) for (const f of fs) { A.setFrame(f); box.union(c.viewer.poseBox()); }
      const cv = document.createElement('canvas');
      cv.width = cell * cols;
      cv.height = (cell + pad) * rows;
      const g = cv.getContext('2d');
      g.fillStyle = '#1c2026';
      g.fillRect(0, 0, cv.width, cv.height);
      g.font = '13px system-ui, sans-serif';
      for (let r = 0; r < vs.length; r++) {
        const look = rest.orbit ? o : { ...o, view: vs[r] };
        lookFrom(look);
        for (let i = 0; i < fs.length; i++) {
          A.setFrame(fs[i]);
          const x = (i % cols) * cell;
          const y = (r * Math.ceil(fs.length / cols) + Math.floor(i / cols)) * (cell + pad);
          g.drawImage(animShot({ ...look, box: box || focusBox(rest.focus), width: cell, height: cell }), x, y + pad);
          g.fillStyle = '#e8eaf0';
          g.fillText(`${vs[r]} · ${fs[i]}`, x + 8, y + 15);
        }
        await sleep(0);
      }
      A.setFrame(was);
      return { image: cv.toDataURL('image/png'), info: { model: A.name, motion: m.name, frames: fs, views: rest.orbit ? [o.orbit] : vs, focus: rest.focus?.bone || (rest.focus ? 'box' : null), mode: o.mode, backfaces: rest.backfaces || null, size: [cv.width, cv.height], layout: cols === fs.length ? 'columns — frames, rows — views' : `each view takes ${Math.ceil(fs.length / cols)} rows of ${cols} frames; every cell is labelled "view · frame"` } };
    },

    async export_anim_prepare({ model, pack, format }) {
      await openAnim(model);
      needBound();
      await A.flushClip();
      const p = pack ? A.packs.find((x) => x.name.toLowerCase() === String(pack).trim().toLowerCase()) : null;
      if (pack && !p) throw new Error(`Pack not found: ${pack}. Packs: ${A.packs.map((x) => x.name).join(', ') || 'none'}.`);
      const clips = A.clips.filter((x) => (!p || x.pack === p.id) && Object.keys(x.keys).length);
      if (!clips.length) throw new Error('No motions with keys to export.');
      toast(t('mcp.exporting', { fmt: String(format).toUpperCase(), name: A.name }));
      const { path, file } = await A.buildExport(p?.id || null, clips);
      return {
        path, name: file, face: A.name, fps: Math.max(...clips.map((x) => x.fps)),
        info: { model: A.name, bones: A.bones.length, motions: clips.map((x) => ({ name: exportName(x), frames: x.frames, fps: x.fps, seconds: +(x.frames / x.fps).toFixed(2) })) },
      };
    },

    async paint_prepare({ model }) {
      await openAnim(model);
      const m = S.library.find((x) => x.name === A.name);
      if (!m?.paint) throw new Error(`${A.name} did not come from a 3DPainter project, so there is no project to save into. Use export_animation instead.`);
      const mark = errMark();
      const info = await c.paintProject(m);
      if (!info) throw new Error(newErr(mark) || 'The model has no bound skeleton yet.');
      return { name: m.name, project: info.project, file: info.file, home: info.saved || info.source || null, changed: info.changed || [] };
    },

    async paint_saved({ name, path }) {
      await api(`/painter/model/${encodeURIComponent(name)}/saved`, { method: 'POST', body: { path } });
      toast(t('paint.saved', { path }));
      return { ok: true };
    },

    async mark_done({ task }) {
      const tk = await openTask(await findTask(task));
      if (tk.state === 'done') return { already: true, task: taskSummary(tk) };
      if (tk.running) throw new Error('The agent is working. Wait (wait_for_task) or stop it first.');
      await until(() => $('#bar-done'), 5000);
      await press($('#bar-done'), 'No "Done" button: the task has no model shown yet.');
      await until(async () => { await c.refreshTask(); return S.task?.state === 'done'; }, 10000, 500);
      return taskSummary(S.task);
    },

    async delete_task({ task, confirm }) {
      if (confirm !== true) throw new Error('Pass confirm:true to delete a task.');
      const tk = await findTask(task);
      if (tk.agent_state === 'running') throw new Error('The agent of this task is working. Stop it first.');
      const item = [...document.querySelectorAll('#tasks .item')].find((n) => n.querySelector('.t')?.textContent === tk.name);
      flash(item);
      await sleep(400);
      await api(`/tasks/${tk.id}`, { method: 'DELETE' });
      toast(t('task.deleted', { name: tk.name }));
      if (S.sel === tk.id) await c.selectTask(null);
      await c.refreshTasks();
      return { deleted: tk.id, name: tk.name, note: 'Chat and versions went to the Trash; out/ files are kept.' };
    },

    async blender_status() {
      let v = null;
      try { v = await api('/blender'); } catch { /* сервер перезапускается */ }
      const found = H.health?.blender?.bin !== false;
      flash($('#blender'));
      return {
        found, running: !!v?.online, background: !!v?.background, version: v?.version || null, file: v?.file || null,
        note: !found ? 'Blender is not found. The owner must set its path in 3DModelist ▸ Settings ▸ Blender.'
          : v?.online ? 'Blender is connected.' : 'Blender is not running — fine: the app starts it without a window when an agent turn starts.',
      };
    },

    async notify({ key, params }) { toast(t(key, params)); return { ok: true }; },
  };

  window.__mcp = {
    async call(name, args = {}) {
      const fn = tools[name];
      if (!fn) throw new Error(`Unknown tool: ${name}`);
      lastCall = Date.now();
      try {
        return await fn(args || {});
      } catch (e) {
        throw new Error(SAY[e.code]?.(e.params || {}) || (e.code ? errText(e) : e.message));
      }
    },
    status(s) {
      st = { ...st, ...s };
      if (s.activity !== undefined && s.activity) lastCall = Date.now();
      renderPill();
    },
  };
}
