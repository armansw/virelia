const { app, BrowserWindow, ipcMain, Menu, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const CONFIG_PATH = () => path.join(app.getPath('userData'), 'config.json');

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH(), 'utf8'));
  } catch {
    return {};
  }
}

function saveConfig(cfg) {
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH()), { recursive: true });
    fs.writeFileSync(CONFIG_PATH(), JSON.stringify(cfg, null, 2));
  } catch {
    // ignore
  }
}

async function probeLocalVirelia() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 900);
    const res = await fetch('http://127.0.0.1:8788/healthz', { signal: ctrl.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

let mainWin = null;

async function openServerOrPicker(win, forcePicker = false) {
  const cfg = loadConfig();
  if (!forcePicker) {
    if (cfg.serverUrl) {
      await win.loadURL(cfg.serverUrl);
      return;
    }
    if (await probeLocalVirelia()) {
      await win.loadURL('http://127.0.0.1:8788/');
      return;
    }
  }
  await win.loadFile(path.join(__dirname, 'connect.html'));
}

function createWindow() {
  mainWin = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 760,
    minHeight: 520,
    backgroundColor: '#0e0b13',
    title: 'Virelia',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 15 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Add subtle macOS traffic-light safe-area spacing inside Virelia sidebar
  mainWin.webContents.on('did-finish-load', () => {
    if (process.platform === 'darwin') {
      mainWin.webContents.insertCSS(`
        .sidebar-head { padding-top: 38px !important; -webkit-app-region: drag; }
        .sidebar-head button, .sidebar-head input, .sidebar-head a { -webkit-app-region: no-drag; }
        .topbar { -webkit-app-region: drag; }
        .topbar button, .topbar input, .topbar a, .topbar-capsule { -webkit-app-region: no-drag; }
      `).catch(() => {});
    }
  });

  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  openServerOrPicker(mainWin, false);
}

function buildMenu() {
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: 'Switch Virelia Server…',
          accelerator: 'CmdOrCtrl+,',
          click: () => mainWin && openServerOrPicker(mainWin, true),
        },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

ipcMain.handle('virelia:get-config', () => loadConfig());
ipcMain.handle('virelia:connect', async (_evt, rawUrl) => {
  let url = String(rawUrl || '').trim();
  if (!url) throw new Error('Enter a Virelia server URL');
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  // Never persist a one-time sign-in link: store the server URL without its #fragment.
  const cfg = { ...loadConfig(), serverUrl: url.split('#')[0] };
  saveConfig(cfg);
  if (mainWin) await mainWin.loadURL(url);
  return { ok: true };
});

app.whenReady().then(() => {
  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
