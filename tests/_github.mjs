// Test helpers: fake GitHub API responses. Nothing here reaches the network.
const DL = 'https://github.com/armansw/virelia/releases/download';

export function releaseJson(tag, extra = {}) {
  return {
    tag_name: tag,
    name: `Virelia ${tag}`,
    body: `Changes in ${tag}`,
    draft: false,
    prerelease: false,
    published_at: '2026-12-01T10:00:00Z',
    html_url: `https://github.com/armansw/virelia/releases/tag/${tag}`,
    assets: [
      { name: 'Virelia-android.apk', browser_download_url: `${DL}/${tag}/Virelia-android.apk`, size: 1000 },
      { name: 'Virelia-macOS-arm64.dmg', browser_download_url: `${DL}/${tag}/Virelia-macOS-arm64.dmg`, size: 2000 },
      { name: 'Virelia-macOS-x64-unsigned.dmg', browser_download_url: `${DL}/${tag}/Virelia-macOS-x64-unsigned.dmg`, size: 3000 },
    ],
    ...extra,
  };
}

export function jsonResponse(status, data, headers = {}) {
  return new Response(data === undefined ? null : JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** A fetch that answers releases/latest (and compare) like GitHub would. */
export function fakeGitHub({ tag = 'v1.1.0', compare = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (!String(url).startsWith('https://api.github.com/repos/armansw/virelia/')) throw new Error(`unexpected URL ${url}`);
    if (url.endsWith('/releases/latest')) return jsonResponse(200, releaseJson(tag));
    if (url.includes('/compare/') && compare) return jsonResponse(200, compare);
    return jsonResponse(404, { message: 'Not Found' });
  };
  return { fetchImpl, calls };
}
