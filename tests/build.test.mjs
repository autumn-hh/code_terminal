import test from 'node:test';
import assert from 'node:assert/strict';
import { obsolete } from '../scripts/build.mjs';

const backup = (time, hash = String(time), name = 'code-terminal.running-' + time + '.exe') =>
  ({ name, time, hash, path: 'Release/' + name });

test('keep the two most recent distinct rollback versions and ignore unrelated files', () => {
  const old = backup(1);
  const duplicate = backup(3, '4');
  const identical = backup(6, 'current', 'code-terminal-rollback-' + 'a'.repeat(64) + '.exe');
  const files = [old, backup(2), duplicate, backup(4), identical,
    backup(7, 'server', 'code-terminal-server.exe'), backup(8, 'user', 'code-terminal-personal.exe')];
  assert.deepEqual(obsolete(files, 'current', new Set()), [identical, duplicate, old]);
});

test('running backup is protected even if older than the rollback window', () => {
  const running = backup(1, 'current', 'code-terminal-40cf13e-running.exe');
  assert.deepEqual(obsolete([running, backup(2), backup(3)], 'current', new Set([running.path.toLowerCase()])), []);
});
