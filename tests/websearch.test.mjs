// Web search (M4): never posted to a hard-coded address. It runs only through
// a configured provider (SearXNG, Brave) or a VIOLET hub identified by its
// contract, with a timeout, and only when the message or the account setting
// asks for it. Loopback fakes and stubbed fetch only.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { looksLikeSearch, resolveSearchProvider, searchDecision, violetHubIdentified, webSearch } from '../websearch.mjs';

test('when to search: the message toggle, then the account setting', () => {
  const news = 'What is the latest news about the Rust release?';
  assert.equal(looksLikeSearch(news), true);
  assert.equal(looksLikeSearch('hello'), false);
  assert.equal(searchDecision('explain mutexes', 'on', 'off'), 'search', 'explicit toggle always searches');
  assert.equal(searchDecision(news, 'off', 'auto'), 'none');
  assert.equal(searchDecision(news, 'auto', 'off'), 'none');
  assert.equal(searchDecision(news, 'auto', 'ask'), 'suggest', 'ask: offered, nothing sent');
  assert.equal(searchDecision(news, 'auto', 'auto'), 'search');
  assert.equal(searchDecision('explain mutexes', 'auto', 'auto'), 'none');
});

test('provider: only what is configured; VIOLET only when identified by its contract', async () => {
  assert.equal(await resolveSearchProvider({ env: {} }), null);
  assert.equal((await resolveSearchProvider({ env: { VIRELIA_SEARXNG_URL: 'http://127.0.0.1:8888/' } })).url, 'http://127.0.0.1:8888');
  assert.equal((await resolveSearchProvider({ env: { VIRELIA_BRAVE_API_KEY: 'k' } })).type, 'brave');
  assert.equal(await resolveSearchProvider({ env: { VIRELIA_SEARCH: 'off', VIRELIA_BRAVE_API_KEY: 'k' } }), null);
  assert.equal((await resolveSearchProvider({ env: {}, settings: { searxngUrl: 'http://10.0.0.5:8080' } })).type, 'searxng');
  const seen = [];
  const notViolet = async (u) => {
    seen.push(String(u));
    return new Response('{"status":"ok"}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  // Not allowed to look: nothing is contacted at all.
  assert.equal(await resolveSearchProvider({ env: {}, violetAllowed: false, fetchImpl: notViolet }), null);
  assert.equal(seen.length, 0);
  assert.equal(await violetHubIdentified({ fetchImpl: notViolet, force: true }), false, 'something else on 8080 is not a hub');
  const hub = async () => new Response('{"models":[],"switching":false}', { status: 200, headers: { 'content-type': 'application/json' } });
  assert.equal(await violetHubIdentified({ fetchImpl: hub, force: true }), true);
  assert.equal((await resolveSearchProvider({ env: {}, violetAllowed: true, fetchImpl: hub })).type, 'violet');
});

test('SearXNG and Brave results become numbered, untrusted sources', async () => {
  const srv = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    assert.equal(u.searchParams.get('format'), 'json');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ results: [{ title: 'Rust 1.99 <b>released</b>', url: 'https://blog.rust-lang.org/x', content: 'Notes' }, { title: 'bad', url: 'javascript:alert(1)' }] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const found = await webSearch({ type: 'searxng', label: 'SearXNG', url: `http://127.0.0.1:${srv.address().port}` }, 'rust release');
    assert.equal(found.provider, 'SearXNG');
    assert.deepEqual(found.items, [{ index: 1, title: 'Rust 1.99 released', url: 'https://blog.rust-lang.org/x', domain: 'blog.rust-lang.org' }]);
    assert.match(found.ctxBlocks, /^\[1\] Rust 1\.99 released/);
  } finally {
    srv.close();
  }
  let sentKey = '';
  const brave = async (url, init) => {
    sentKey = init.headers['X-Subscription-Token'];
    assert.match(String(url), /^https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search\?/);
    return new Response(JSON.stringify({ web: { results: [{ title: 'T', url: 'https://e.com/a', description: 'D' }] } }), { status: 200 });
  };
  const b = await webSearch({ type: 'brave', label: 'Brave Search', key: 'bk' }, 'q', { fetchImpl: brave });
  assert.equal(sentKey, 'bk');
  assert.equal(b.items[0].domain, 'e.com');
});

test('a hanging search provider times out', async () => {
  const srv = createServer(() => {});
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const t0 = Date.now();
    await assert.rejects(webSearch({ type: 'searxng', label: 'SearXNG', url: `http://127.0.0.1:${srv.address().port}` }, 'q', { timeoutMs: 300 }));
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});
