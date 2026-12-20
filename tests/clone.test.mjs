import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCloneTarget } from '../telegram-bot.mjs';

test('/clone accepts plain repository URLs and rejects injection', () => {
  assert.deepEqual(parseCloneTarget('https://github.com/armansw/virelia.git', '/w'), { ok: true, url: 'https://github.com/armansw/virelia.git', dest: '/w/virelia' });
  assert.equal(parseCloneTarget('git@github.com:armansw/virelia.git', '/w').dest, '/w/virelia');
  assert.equal(parseCloneTarget('ssh://git@example.com:2222/team/app', '/w').dest, '/w/app');
  for (const bad of [
    'https://x/y"; rm -rf ~; echo "',
    'https://x/$(id)',
    '--upload-pack=touch /tmp/pwned https://x/y',
    'ext::sh -c touch% /tmp/pwned',
    'ssh://-oProxyCommand=touch/x',
    'file:///etc',
    'https://x/..',
    '',
  ]) {
    assert.equal(parseCloneTarget(bad, '/w').ok, false, bad);
  }
});
