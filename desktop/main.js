const { app, BrowserWindow, ipcMain, Menu, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { isAllowedInApp, normalizeServerUrl } = require('./url-policy');

const RELEASES_URL = 'https://github.com/armansw/virelia/releases/latest';
const CONNECT_PAGE = path.join(__dirname, 'connect.html');
const CONNECT_URL = pathToFileURL(CONNECT_PAGE).toString();
let serverOrigin = '';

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
    fs.writeFileSync(CONFIG_PATH(), JSON.stringify(cfg, null, 2), { mode: 0o600 });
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
      try {
        const { url, origin } = normalizeServerUrl(cfg.serverUrl);
        serverOrigin = origin;
        await win.loadURL(url);
        return;
      } catch {
        // stored URL no longer acceptable (e.g. remote http): ask again
      }
    }
    if (await probeLocalVirelia()) {
      serverOrigin = 'http://127.0.0.1:8788';
      await win.loadURL('http://127.0.0.1:8788/');
      return;
    }
  }
  serverOrigin = '';
  await win.loadFile(CONNECT_PAGE);
}

// IPC is only answered for the bundled server picker, never for a remote page.
function fromConnectPage(evt) {
  const url = evt.senderFrame?.url || '';
  return url.split('#')[0] === CONNECT_URL;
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
      sandbox: true,
      webSecurity: true,
    },
  });

  // Stay on the chosen server: links elsewhere open in the browser, and a
  // redirect to another origin is stopped too. Since Electron 25 the URL is on
  // the event object; the positional argument is deprecated.
  const keepOnServer = (event, legacyUrl) => {
    if (event?.isMainFrame === false) return;
    const url = String(event?.url || legacyUrl || '');
    if (url.split('#')[0] === CONNECT_URL || isAllowedInApp(url, serverOrigin)) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  };
  mainWin.webContents.on('will-navigate', keepOnServer);
  mainWin.webContents.on('will-redirect', keepOnServer);
  // Only the server itself gets the few permissions the app uses (microphone
  // for voice input, clipboard for copy buttons, notifications for finished,
  // failed and approval-needed turns, shown as native desktop notifications);
  // everything else is denied.
  const APP_PERMISSIONS = new Set(['media', 'clipboard-sanitized-write', 'fullscreen', 'notifications']);
  mainWin.webContents.session.setPermissionRequestHandler((wc, permission, callback, details) => {
    const origin = (() => {
      try {
        return new URL(details?.requestingUrl || wc.getURL()).origin;
      } catch {
        return '';
      }
    })();
    callback(APP_PERMISSIONS.has(permission) && Boolean(serverOrigin) && origin === serverOrigin);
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

  // A notification click calls window.focus() in the page; bring the
  // (possibly minimised) window back for it.
  mainWin.webContents.on('focus', () => {
    if (mainWin.isMinimized()) mainWin.restore();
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
        {
          // The Virelia web app shows a notice with the new DMG when one is
          // out; this opens the release page in the browser at any time.
          label: 'Check for Updates…',
          click: () => shell.openExternal(RELEASES_URL),
        },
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

ipcMain.handle('virelia:get-config', (evt) => {
  if (!fromConnectPage(evt)) throw new Error('Not allowed');
  const { serverUrl = '' } = loadConfig();
  return { serverUrl };
});
ipcMain.handle('virelia:connect', async (evt, rawUrl) => {
  if (!fromConnectPage(evt)) throw new Error('Not allowed');
  const { url, origin } = normalizeServerUrl(rawUrl);
  // Never persist a one-time sign-in link: store the server URL without its #fragment.
  const cfg = { ...loadConfig(), serverUrl: url.split('#')[0] };
  saveConfig(cfg);
  serverOrigin = origin;
  if (mainWin) await mainWin.loadURL(url);
  return { ok: true };
});

// Lets the Virelia web app tell which desktop version (and Mac architecture)
// it runs in, so it can offer the matching DMG when a newer one is released.
app.userAgentFallback = `${app.userAgentFallback} VireliaDesktop/${app.getVersion()} (${process.platform}; ${process.arch})`;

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
