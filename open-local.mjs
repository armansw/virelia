import {mkdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn, spawnSync} from 'node:child_process';
import {issueLoginTicket} from './auth.mjs';
import {readHubKeys} from './vault.mjs';

// Usage: node open-local.mjs [--print] <dataDir>
// Mints a one-time sign-in link (valid 2 minutes, usable once) from the hub's
// signing key. With --print the link is written to this terminal only, for
// headless installs; it is never logged by the service.
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const printOnly = args[0] === '--print';
const dataDir = printOnly ? args[1] : args[0];
const keys = readHubKeys(dataDir);
if (!keys) throw new Error(`Virelia keys not found in ${dataDir}; start the service first.`);
const localUrl = `http://127.0.0.1:${process.env.WEBAPP_PORT || 8788}`;
const baseUrl = ((printOnly && process.env.WEBAPP_URL) || localUrl).replace(/\/+$/, '');
const url = `${baseUrl}/#login=${encodeURIComponent(issueLoginTicket('local-admin', keys.signingKey))}`;
if (printOnly) {
  console.log(url);
  process.exit(0);
}

// Prefer native frameless GTK3 + WebKit2 desktop shell (Claude Desktop look, zero Chrome chrome)
const desktopScript = join(here, 'virelia-desktop.py');
const probeWebkit = spawnSync(
  'python3',
  ['-c', 'import gi; gi.require_version("Gtk","3.0"); gi.require_version("WebKit2","4.1"); from gi.repository import Gtk, WebKit2'],
  {stdio: 'ignore'},
);

if (probeWebkit.status === 0) {
  // The link goes over stdin, not argv, so it never shows up in `ps`.
  const child = spawn('python3', [desktopScript, '-', dataDir], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  child.stdin.end(`${url}\n`);
  child.unref();
} else {
  // Fallback to standalone browser app mode if GTK3/WebKit2 is unavailable. The
  // browser needs the link on its command line; it is single-use and expires
  // within two minutes.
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
