/**
 * Оболочка 3DModelist для десктопа.
 *
 * Внутри приложения поднимается тот же сервер, что `npm run server` в
 * браузерном режиме (server/server.mjs), а окно показывает его страницу.
 * Страница остаётся обычной веб-страницей без доступа к Node; из окна ей
 * нужен ровно один мостик — выбрать папку системным диалогом (preload.cjs).
 */

const { app, BrowserWindow, Menu, shell, ipcMain, dialog, nativeTheme, clipboard } = require('electron');
const { McpServer } = require('./mcp.cjs');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

// Данные приложения: ~/Library/Application Support/3DModelist — там же их
// ищет сервер (server/settings.mjs), и браузерный режим делит с окном те же
// настройки. Для проверок можно подсунуть свою папку.
if (process.env.MODELIST_USER_DATA) app.setPath('userData', process.env.MODELIST_USER_DATA);
process.env.MODELIST_HOME = app.getPath('userData');

const DEV_URL = process.env.MODELIST_DEV_URL;
let win = null;
let server = null;
let url = null;
let settingsMod = null;   // server/settings.mjs — рабочая папка для MCP
let mcp = null;           // MCP-сервер для других сессий Claude (electron/mcp.cjs)

async function startServer() {
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'server', 'server.mjs')).href);
  // 8770 — как у браузерного режима; занят (браузерный сервер уже работает) — любой свободный.
  const r = await mod.start({ port: 8770, fallback: true });
  server = mod;
  url = `http://127.0.0.1:${r.port}/`;
  console.log('[3DModelist] сервер:', url);
  settingsMod = await import(pathToFileURL(path.join(__dirname, '..', 'server', 'settings.mjs')).href);
}

// MCP: свой порт и ключ в mcp.json рядом с настройками; по умолчанию выключен.
async function startMcp() {
  mcp = new McpServer({
    file: path.join(app.getPath('userData'), 'mcp.json'),
    page: () => (win && !win.isDestroyed() ? win.webContents : null),
    serverUrl: () => url,
    workspace: () => { try { return settingsMod.load().workspace || ''; } catch { return ''; } },
    version: app.getVersion(),
  });
  if (mcp.cfg.enabled) await mcp.start();
}
ipcMain.handle('mcp-state', () => mcp?.state() || null);
ipcMain.handle('mcp-update', (_e, patch) => mcp?.update(patch || {}));
ipcMain.handle('mcp-new-key', () => mcp?.newKey());
ipcMain.handle('mcp-copy', (_e, s) => { clipboard.writeText(String(s || '')); return true; });
ipcMain.handle('mcp-pick-folder', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

// Цвет окна до отрисовки страницы — по теме из настроек, иначе тёмная тема мигает светлым.
function windowBackground() {
  let theme = 'system';
  try {
    const s = JSON.parse(require('node:fs').readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8'));
    theme = s.ui?.theme || 'system';
  } catch { /* первый запуск — настроек ещё нет */ }
  const dark = theme === 'dark' || (theme === 'system' && nativeTheme.shouldUseDarkColors);
  return dark ? '#191f25' : '#eeeeec';   // --bg из src/style.css
}

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 950,
    minWidth: 1100,
    minHeight: 680,
    title: '3DModelist',
    backgroundColor: windowBackground(),
    // Мак: без полосы заголовка — кнопки окна поверх левой колонки, тянуть окно
    // можно за её верх и шапку правой панели (src/style.css, [data-frame="mac"]).
    ...(isMac ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 18, y: 18 } } : {}),
    // Проверки (снимок, самопроверка) — в невидимом окне: не всплывают у человека на экране.
    show: !(process.env.MODELIST_SCREENSHOT || process.env.MODELIST_SELFTEST || process.env.MODELIST_HEADLESS),
    paintWhenInitiallyHidden: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Окно за другими или свёрнуто — часы агента и команды Claude идут как обычно.
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  // MODELIST_OPEN=out/<папка>/<файл>.glb — открыть модель сразу (для снимков и проверок).
  const open = process.env.MODELIST_OPEN ? '#model=' + encodeURIComponent(process.env.MODELIST_OPEN) : '';
  win.loadURL((DEV_URL || url) + open);

  win.webContents.on('did-finish-load', async () => {
    setTimeout(() => mcp?.pushStatus(), 1500);          // строка «Claude подключён» в окне
    // Снимок окна для README: MODELIST_SCREENSHOT=docs/screenshot.png npm run desktop
    if (process.env.MODELIST_SCREENSHOT) {
      await new Promise((r) => setTimeout(r, Number(process.env.MODELIST_SCREENSHOT_DELAY || 4000)));
      // Действие перед снимком (раскрыть меню, открыть окно) — для проверок в самом приложении.
      if (process.env.MODELIST_SCREENSHOT_JS) {
        const res = await win.webContents.executeJavaScript(process.env.MODELIST_SCREENSHOT_JS).catch((e) => console.error('[3DModelist] действие:', e.message));
        if (res !== undefined) console.log('[3DModelist] действие →', JSON.stringify(res));
        await new Promise((r) => setTimeout(r, 800));
      }
      const img = await win.webContents.capturePage();
      require('node:fs').writeFileSync(process.env.MODELIST_SCREENSHOT, img.toPNG());
      console.log('[3DModelist] снимок:', process.env.MODELIST_SCREENSHOT);
      app.quit();
      return;
    }
    if (!process.env.MODELIST_SELFTEST) return;
    // Дымовая проверка сборки: страница поднялась, сервер отвечает, значок на месте.
    try {
      const report = await win.webContents.executeJavaScript(`
        new Promise((resolve) => setTimeout(async () => {
          const h = await fetch('/api/health').then((r) => r.json()).catch((e) => ({ error: e.message }));
          const icon = document.querySelector('.logo');
          resolve(JSON.stringify({
            версия: h.version,
            папка: h.workspace,
            claude: h.claude,
            blender: h.blender,
            fal: h.fal,
            python: h.python,
            значок: icon ? icon.complete && icon.naturalWidth > 0 : 'нет узла',
            панель: !!document.querySelector('#panel .panel-title'),
            мостик: typeof window.modelist?.pickFolder,
            вход: typeof window.modelist?.claudeLogin,
            приветствие: !!document.querySelector('.welcome'),
            язык: document.documentElement.lang,
            тема: document.documentElement.dataset.theme || 'system',
            масштаб: getComputedStyle(document.documentElement).getPropertyValue('--ui').trim(),
            ошибка: document.querySelector('.toast.err')?.textContent || null,
          }));
        }, 2500));
      `);
      console.log('[3DModelist] самопроверка:', report);
    } catch (e) {
      console.error('[3DModelist] самопроверка не прошла:', e.message);
    }
    app.quit();
  });
  // Во весь экран кнопок окна нет — странице не нужно оставлять под них место.
  win.on('enter-full-screen', () => win.webContents.send('fullscreen', true));
  win.on('leave-full-screen', () => win.webContents.send('fullscreen', false));
  win.webContents.on('did-fail-load', (_e, code, desc, u) => {
    console.error('[3DModelist] страница не загрузилась:', code, desc, u);
  });

  // Внешние ссылки (установка Claude Code, ключи fal) — в браузер.
  win.webContents.setWindowOpenHandler(({ url: u }) => {
    if (/^https?:/.test(u)) shell.openExternal(u);
    return { action: 'deny' };
  });
  // Скачивание GLB/.blend — системный диалог «Сохранить».
  win.webContents.session.on('will-download', (_e, item) => {
    item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), item.getFilename()) });
  });
}

// «Правка» — своими пунктами, а не ролью editMenu: роли съедали ⌘Z, ⌘C и ⌘V
// раньше страницы, и отмена правок скелета и копия позы не работали (28.09).
// Клавишу решает страница: в поле ввода — правка текста (обратно через
// edit-native), на модели — отмена и повтор правок, копия и вставка позы.
const EDIT_LABELS = {
  ru: ['Правка', 'Отменить', 'Повторить', 'Вырезать', 'Копировать', 'Вставить', 'Выбрать все'],
  uk: ['Редагування', 'Скасувати', 'Повторити', 'Вирізати', 'Копіювати', 'Вставити', 'Вибрати все'],
  en: ['Edit', 'Undo', 'Redo', 'Cut', 'Copy', 'Paste', 'Select All'],
  de: ['Bearbeiten', 'Widerrufen', 'Wiederholen', 'Ausschneiden', 'Kopieren', 'Einsetzen', 'Alles auswählen'],
  fr: ['Édition', 'Annuler', 'Rétablir', 'Couper', 'Copier', 'Coller', 'Tout sélectionner'],
  nl: ['Wijzig', 'Herstel', 'Opnieuw', 'Knip', 'Kopieer', 'Plak', 'Selecteer alles'],
  es: ['Edición', 'Deshacer', 'Rehacer', 'Cortar', 'Copiar', 'Pegar', 'Seleccionar todo'],
};
const EDIT_ACTIONS = ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'];

function editMenu() {
  const L = EDIT_LABELS[app.getLocale().slice(0, 2)] || EDIT_LABELS.en;
  const send = (a) => () => win?.webContents.send('edit', a);
  return { label: L[0], submenu: [
    { label: L[1], accelerator: 'CmdOrCtrl+Z', click: send('undo') },
    { label: L[2], accelerator: 'Shift+CmdOrCtrl+Z', click: send('redo') },
    { type: 'separator' },
    { label: L[3], accelerator: 'CmdOrCtrl+X', click: send('cut') },
    { label: L[4], accelerator: 'CmdOrCtrl+C', click: send('copy') },
    { label: L[5], accelerator: 'CmdOrCtrl+V', click: send('paste') },
    { label: L[6], accelerator: 'CmdOrCtrl+A', click: send('selectAll') },
  ] };
}
ipcMain.on('edit-native', (e, a) => { if (EDIT_ACTIONS.includes(a)) e.sender[a](); });

// На Маке меню страницы (Файл, Вид, Задача, Blender, Справка) живёт в
// системной строке вверху экрана, а не отдельной полосой в окне (владелец 01.11).
// Страница присылает описание — надписи, клавиши, галочки; щелчок уходит
// обратно в страницу номером меню и пункта.
const isMac = process.platform === 'darwin';
let pageMenu = null;      // [{ title, items: ['-' | { label, hint, type, checked, enabled }] }]
let pageMenuKey = '';     // надписи и клавиши: поменялись — меню собирается заново

// Подсказка страницы («⌘N», «⌘−», «F1», «1») → клавиша меню.
function accel(hint) {
  if (!hint) return undefined;
  const mod = /^(⌘|Ctrl\+)/.test(hint);
  const k = hint.replace(/^(⌘|Ctrl\+)/, '');
  return (mod ? 'CmdOrCtrl+' : '') + ({ '+': 'Plus', '−': '-' }[k] || k);
}

function pageSubmenu(m, mi) {
  return { label: m.title, submenu: m.items.map((it, ii) => (it === '-' ? { type: 'separator' } : {
    id: `page:${mi}:${ii}`, label: it.label, type: it.type, checked: it.checked, enabled: it.enabled,
    accelerator: accel(it.hint),
    // Клавиши страница ловит сама (и в поле ввода не трогает) — нажатие,
    // дошедшее до меню, второй раз не исполняем.
    click: (_i, _w, e) => { if (!e?.triggeredByAccelerator) win?.webContents.send('menu', mi, ii); },
  })) };
}

ipcMain.on('page-menu', (_e, menus) => {
  if (!isMac || !Array.isArray(menus)) return;
  const key = JSON.stringify(menus.map((m) => [m.title, m.items.map((it) => (it === '-' ? it : [it.label, it.hint, it.type]))]));
  pageMenu = menus;
  if (key !== pageMenuKey) { pageMenuKey = key; buildMenu(); return; }
  // Те же пункты — только галочки и доступность, без пересборки (не закрывает раскрытое меню).
  const menu = Menu.getApplicationMenu();
  menus.forEach((m, mi) => m.items.forEach((it, ii) => {
    const item = it !== '-' && menu?.getMenuItemById(`page:${mi}:${ii}`);
    if (item) { item.checked = it.checked; item.enabled = it.enabled; }
  }));
});

// Системное меню: подписи ролей macOS показывает на языке системы, а язык
// самой студии выбирается в её настройках.
function buildMenu() {
  const own = isMac && pageMenu ? pageMenu.map(pageSubmenu) : [];
  const file = own.shift();
  const help = own.pop();
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: 'appMenu' }] : []),
    ...(file ? [file] : []),
    editMenu(),
    ...own,                                   // Вид, Задача, Blender
    // viewMenu не берём: его ⌘+/⌘− масштабирует страницу, а у студии свой
    // размер интерфейса на тех же клавишах — один смысл, один регулятор.
    { role: 'windowMenu', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'togglefullscreen' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'front' }] },
    ...(help ? [{ ...help, role: 'help' }] : []),
  ]));
}

// Вход в Claude по подписке делается в самой программе claude (/login).
// Открываем Терминал сразу с ней — человеку остаётся нажать Enter и войти.
ipcMain.handle('claude-login', async () => {
  const { load } = await import(pathToFileURL(path.join(__dirname, '..', 'server', 'settings.mjs')).href);
  const c = load().claude;
  const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;          // одинарные кавычки для shell
  const cmd = (c.configDir ? `CLAUDE_CONFIG_DIR=${q(c.configDir)} ` : '') + q(c.bin || 'claude');
  const osa = (v) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');       // кавычки для AppleScript
  require('node:child_process').execFile('osascript', [
    '-e', `tell application "Terminal" to do script "${osa(cmd)}"`,
    '-e', 'tell application "Terminal" to activate',
  ]);
  return true;
});

// Показать папку в Finder — только внутри рабочей папки.
ipcMain.handle('open-path', async (_e, p) => {
  const { load } = await import(pathToFileURL(path.join(__dirname, '..', 'server', 'settings.mjs')).href);
  const root = load().workspace;
  const abs = path.resolve(String(p || ''));
  if (!root || !(abs === root || abs.startsWith(root + path.sep))) return false;
  const err = await shell.openPath(abs);
  return !err;
});

// Проект 3DPainter из рабочей папки — копией туда, куда скажет человек
// (по умолчанию — откуда его открывали: «Сохранить» поверх своего файла).
ipcMain.handle('save-paint', async (_e, rel, defaultPath) => {
  const { load } = await import(pathToFileURL(path.join(__dirname, '..', 'server', 'settings.mjs')).href);
  const root = load().workspace;
  const src = path.resolve(root || '/', String(rel || ''));
  if (!root || !src.startsWith(root + path.sep) || !/\.3dpaint$/i.test(src) || !fs.existsSync(src)) return null;
  const def = typeof defaultPath === 'string' && path.isAbsolute(defaultPath) ? defaultPath : path.join(app.getPath('documents'), path.basename(src));
  const r = await dialog.showSaveDialog(win, { defaultPath: def, filters: [{ name: '3DPainter', extensions: ['3dpaint'] }] });
  if (r.canceled || !r.filePath) return null;
  const dst = /\.3dpaint$/i.test(r.filePath) ? r.filePath : r.filePath + '.3dpaint';
  fs.copyFileSync(src, dst + '.part');
  fs.renameSync(dst + '.part', dst);
  return dst;
});

// Открыть проект в 3DPainter (macOS: open -a; программа сама ловит open-file).
ipcMain.handle('open-in-painter', async (_e, abs) => {
  const f = String(abs || '');
  if (!path.isAbsolute(f) || !/\.3dpaint$/i.test(f) || !fs.existsSync(f)) return false;
  if (process.platform !== 'darwin') return !(await shell.openPath(f));
  return new Promise((ok) => require('node:child_process').execFile('open', ['-a', '3DPainter', f], (err) => ok(!err)));
});

ipcMain.handle('pick-folder', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Рабочая папка 3DModelist',
    properties: ['openDirectory', 'createDirectory'],
  });
  return r.canceled ? null : r.filePaths[0];
});

app.whenReady().then(async () => {
  buildMenu();
  try {
    await startServer();
  } catch (e) {
    dialog.showErrorBox('3DModelist не запустился', String(e.stack || e));
    app.quit();
    return;
  }
  await startMcp();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Агент и фоновый Blender — отдельные процессы: закрыли приложение — гасим и их.
app.on('before-quit', () => { try { server?.shutdown(); } catch { /* нечего */ } try { mcp?.stop(); } catch { /* нечего */ } });
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
