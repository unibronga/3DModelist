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

import { $, api, toast, fileUrl, base, errText } from './ui.js';
import { t } from './i18n.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'];
const STAGE_NAMES = { 0: 'spec', 1: 'form', 2: 'materials', 3: 'review', 5: 'delivery' };
// Что делает Claude — словами для строки в окне.
const ACT = {
  get_state: 'look', list_tasks: 'look', list_models: 'look', get_messages: 'look', get_spec: 'look', blender_status: 'look',
  open_task: 'open', open_model: 'open', new_task: 'form', fill_task_form: 'form', add_references: 'refs',
  start_task: 'start', send_message: 'message', approve_spec: 'message', stop_task: 'stop', wait_for_task: 'wait',
  screenshot_window: 'shot', screenshot_viewport: 'shot', export_model: 'export', mark_done: 'done', delete_task: 'delete',
};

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
  async function typeInto(field, text) {
    flash(field);
    field.focus();
    const steps = Math.min(text.length, 24);
    for (let i = 1; i <= steps; i++) {
      field.value = text.slice(0, Math.round((text.length * i) / steps));
      field.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(18);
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
    return {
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
    return out;
  }
  const busyTask = () => S.tasks.find((x) => x.agent_state === 'running') || null;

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
      await typeInto($('#f-name'), String(name).trim());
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
      if (d.route !== 'script') { d.route = 'script'; c.renderPanel(); }
      if (a.name != null) await typeInto($('#f-name'), String(a.name));
      if (a.brief != null) await typeInto($('#f-brief'), String(a.brief));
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
      const busy = busyTask();
      if (busy && busy.id !== tk.id) throw new Error(`Another agent is running: ${busy.name} (${busy.id}). Wait for it first.`);
      await typeInto($('#msg'), msg);
      const mark = errMark();
      await press($('#chat-send') || $('#chat-start'));
      const ok = await until(async () => { await c.refreshTask(); return S.task?.running ? true : newErr(mark) ? 'failed' : null; }, 20000, 700);
      if (ok !== true) throw new Error('Not sent: ' + (newErr(mark) || 'the agent did not start') + '.');
      return taskSummary(S.task);
    },

    async approve_spec({ task }) {
      const tk = await openTask(await findTask(task));
      if (tk.running) throw new Error('The agent is working. Wait (wait_for_task) first.');
      const busy = busyTask();
      if (busy && busy.id !== tk.id) throw new Error(`Another agent is running: ${busy.name} (${busy.id}). Wait for it first.`);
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
      }
      if (side) {
        if (!['front', 'q34', 'right', 'back', 'left', 'top'].includes(side)) throw new Error('view must be front, q34, right, back, left or top.');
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
        throw new Error(e.code ? errText(e) : e.message);
      }
    },
    status(s) {
      st = { ...st, ...s };
      if (s.activity !== undefined && s.activity) lastCall = Date.now();
      renderPill();
    },
  };
}
