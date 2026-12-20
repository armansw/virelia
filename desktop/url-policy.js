// URL rules for the desktop shell (kept free of Electron imports so they can
// be unit-tested with plain Node).
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Normalise a server URL typed by the user. Plain http is only accepted for
 * this machine; anything else must be https (tokens travel with every request).
 * Returns { url, origin } or throws with a user-facing message.
 */
function normalizeServerUrl(rawUrl) {
  let url = String(rawUrl || '').trim();
  if (!url) throw new Error('Enter a Virelia server URL');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `https://${url}`;
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('That is not a valid URL');
  }
  if (u.username || u.password) throw new Error('Server URLs must not contain a username or password');
  if (u.protocol === 'http:' && !LOOPBACK.has(u.hostname)) {
    throw new Error('Use https:// for remote servers (plain http is only allowed for this computer)');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s) server URLs are supported');
  return { url: u.toString(), origin: u.origin };
}

/** True when `target` may load inside the app window (same origin as the server). */
function isAllowedInApp(target, serverOrigin) {
  try {
    const u = new URL(String(target));
    if (u.protocol === 'file:') return false; // only the bundled picker, loaded via loadFile
    return Boolean(serverOrigin) && u.origin === serverOrigin;
  } catch {
    return false;
  }
}

module.exports = { normalizeServerUrl, isAllowedInApp };
