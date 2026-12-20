import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { confineLocalPath, readConfinedFile, remoteReadScript, remoteWriteScript, writeConfinedFile } from '../webapp-server.mjs';

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), 'virelia-confine-'));
  const root = join(base, 'project');
  const outside = join(base, 'secret');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'src', 'a.txt'), 'inside');
  writeFileSync(join(outside, 'id_ed25519'), 'PRIVATE');
  symlinkSync(outside, join(root, 'escape'));
  symlinkSync(join(outside, 'id_ed25519'), join(root, 'key-link'));
  return { base, root, outside };
}

test('READ_FILE / WRITE_FILE are confined to the session folder (realpath, symlinks, ..)', () => {
  const { base, root, outside } = sandbox();
  try {
    assert.equal(readConfinedFile(root, 'src/a.txt').content, 'inside');
    assert.equal(readConfinedFile(root, join(root, 'src/a.txt')).content, 'inside');
    assert.throws(() => readConfinedFile(root, '../secret/id_ed25519'), /outside the session folder/);
    assert.throws(() => readConfinedFile(root, join(outside, 'id_ed25519')), /outside/);
    assert.throws(() => readConfinedFile(root, '/etc/passwd'), /outside/);
    assert.throws(() => readConfinedFile(root, 'escape/id_ed25519'), /outside/);
    assert.throws(() => readConfinedFile(root, 'key-link'), /outside/);

    const w = writeConfinedFile(root, 'new/dir/b.txt', 'hello');
    assert.equal(readFileSync(w.path, 'utf8'), 'hello');
    assert.throws(() => writeConfinedFile(root, 'escape/planted', 'x'), /outside/);
    assert.throws(() => writeConfinedFile(root, '../secret/authorized_keys', 'x'), /outside/);
    assert.throws(() => writeConfinedFile(root, 'key-link', 'x'), /outside/);
    assert.equal(existsSync(join(outside, 'planted')), false);
    assert.equal(readFileSync(join(outside, 'id_ed25519'), 'utf8'), 'PRIVATE');
    assert.equal(confineLocalPath(root, '.'), confineLocalPath(root, root));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('remote READ/WRITE scripts enforce the same confinement (run against a local bash)', () => {
  const { base, root, outside } = sandbox();
  const run = (script) => execFileSync('bash', ['-c', script], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    assert.equal(run(remoteReadScript(root, 'src/a.txt')), 'inside');
    assert.throws(() => run(remoteReadScript(root, '../secret/id_ed25519')), /outside the session folder/);
    assert.throws(() => run(remoteReadScript(root, 'escape/id_ed25519')), /outside/);
    run(remoteWriteScript(root, "dir/it's.txt", 'quote\'s $(touch pwned) ok'));
    assert.equal(readFileSync(join(root, 'dir', "it's.txt"), 'utf8'), "quote's $(touch pwned) ok");
    assert.equal(existsSync(join(root, 'pwned')), false);
    assert.throws(() => run(remoteWriteScript(root, 'escape/planted', 'x')), /outside/);
    assert.throws(() => run(remoteWriteScript(root, '/tmp/../' + outside + '/x', 'x')), /outside/);
    assert.equal(existsSync(join(outside, 'planted')), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
