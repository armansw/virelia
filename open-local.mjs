import {mkdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn, spawnSync} from 'node:child_process';
import {issueAppToken} from './webapp-server.mjs';
import {readHubKeys} from './vault.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = process.argv[2];
const keys = readHubKeys(dataDir);
if (!keys) throw new Error(`Virelia keys not found in ${dataDir}; start the service first.`);
const token = issueAppToken('local-admin', keys.signingKey);
const url = 'http://127.0.0.1:8788/#token=' + token;

// Prefer native frameless GTK3 + WebKit2 desktop shell (Claude Desktop look, zero Chrome chrome)
const desktopScript = join(here, 'virelia-desktop.py');
const probeWebkit = spawnSync(
  'python3',
  ['-c', 'import gi; gi.require_version("Gtk","3.0"); gi.require_version("WebKit2","4.1"); from gi.repository import Gtk, WebKit2'],
  {stdio: 'ignore'},
);

if (probeWebkit.status === 0) {
  const child = spawn('python3', [desktopScript, url, dataDir], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
} else {
  // Fallback to standalone browser app mode if GTK3/WebKit2 is unavailable
  const appProfile = join(dataDir, 'desktop-app-profile');
  mkdirSync(appProfile, {recursive: true, mode: 0o700});
  const browsers = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser'];
  let launched = false;
  for (const bin of browsers) {
    const probe = spawnSync('which', [bin], {stdio: 'ignore'});
    if (probe.status === 0) {
      const child = spawn(
        bin,
        [
          `--app=${url}`,
          `--user-data-dir=${appProfile}`,
          '--class=Virelia',
          '--window-size=1320,860',
          '--no-first-run',
          '--no-default-browser-check',
        ],
        {detached: true, stdio: 'ignore'},
      );
      child.unref();
      launched = true;
      break;
    }
  }
  if (!launched) {
    const result = spawnSync('xdg-open', [url], {stdio: 'ignore'});
    process.exitCode = result.status ?? 1;
  }
}
