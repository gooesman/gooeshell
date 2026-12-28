import test from 'node:test';
import assert from 'node:assert/strict';
import { visitDirectory, compareLines, remoteDirectoryScope } from '../src/renderer/file-navigation';

test('directory favorites follow the connected endpoint, even when an existing profile is edited', () => {
  const profile = { id: 'same', host: 'one', port: 22, username: 'demo', name: 'original', privateKeyPath: 'private-file' };
  const scope = remoteDirectoryScope(profile);
  const renamed = { ...profile, name: 'renamed' };
  assert.equal(remoteDirectoryScope(renamed), scope);
  assert(!scope.includes('private-file'));
  for (const change of [{ id: 'other' }, { host: 'two' }, { username: 'admin' }, { port: 2222 }]) {
    assert.notEqual(remoteDirectoryScope({ ...profile, ...change }), scope);
  }
  const jumpHost = { ...profile, auth: 'agent' as const, reuseConnection: true, rememberHost: true };
  assert.notEqual(remoteDirectoryScope({ ...profile, jumpHost }), scope);
  assert.notEqual(remoteDirectoryScope({ ...profile, jumpHost }), remoteDirectoryScope({ ...profile, jumpHost: { ...jumpHost, host: 'two' } }));
});

test('back and forward only commit on successful visits, refresh preserves forward, a new branch drops it', () => {
  let trail = visitDirectory(undefined, '/a');
  trail = visitDirectory(trail, '/b');
  trail = visitDirectory(trail, '/c');
  trail = visitDirectory(trail, '/b', 1);
  assert.equal(visitDirectory(trail, '/b'), trail);
  assert.equal(visitDirectory(trail, '/c', 2).index, 2);
  assert.deepEqual(visitDirectory(trail, '/d').paths, ['/a', '/b', '/d']);
  for (let i=0; i<150; i++) trail = visitDirectory(trail, String(i));
  assert.equal(trail.paths.length, 100);
  assert.equal(trail.paths[trail.index], '149');
});

test('text comparison aligns insertions and deletions and reports line endings and final newlines', () => {
  const result = compareLines('甲\n乙\n丙\n丁', '甲\n新\n乙\n丁');
  assert.deepEqual(result.changes, [{right:2, after:'新'}, {left:3, before:'丙'}]);
  assert.equal(compareLines('甲\n','甲').changes.length,1);
  assert.equal(compareLines('甲\r\n乙','甲\n乙').changes.length,1);
  assert.equal(compareLines('相同','相同').changes.length,0);
  assert.deepEqual(compareLines('x', 'y').changes, [{left:1,before:'x',right:1,after:'y'}]);
});

test('text comparison bounds work for large inputs and preserves original line numbers', () => {
  const same = '相同\n'.repeat(10000);
  assert.equal(compareLines(same+'a',same+'b').changes[0].left,10001);
  const large = compareLines('x\n'.repeat(10000), 'y\n'.repeat(10000));
  assert.equal(large.changes.length,200);
  assert.equal(large.truncated,true);
  assert.equal(large.byPosition,true);
});
