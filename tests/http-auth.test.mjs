import assert from 'node:assert/strict';
import test from 'node:test';
import { readHubKeys } from '../vault.mjs';
import { issueAppToken } from '../webapp-server.mjs';
import { bootServer } from './_server.mjs';

test('session tokens are signed with the dedicated hub key, never the bot token', async () => {
  const botToken = '123456:BOT_TOKEN_AGENTS_CAN_SEE';
  const srv = await bootServer({ botToken });
  try {
    const forged = issueAppToken('local-admin', botToken);
    assert.equal((await srv.call('/api/me', { token: forged })).status, 401);
    const token = await srv.login();
    assert.ok(token);
    assert.equal((await srv.call('/api/me', { token })).status, 200);
    assert.notEqual(readHubKeys(srv.hubDir).signingKey, botToken);
  } finally {
    await srv.close();
  }
});
