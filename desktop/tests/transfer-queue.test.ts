import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { SshService } from '../src/main/ssh-service';
import { parseMcpCall } from '../src/main/mcp-tools';

const request = { sessionId: 'a', direction: 'download' as const, destinationDir: path.resolve('downloads'), source: '/item', resume: true };

test('MCP validates absolute paths for each endpoint and rejects duplicate source aliases', () => {
  const parse = (source: string | string[], destinationDir: string, direction = 'download') =>
    parseMcpCall('transfer_file', { ...request, source, destinationDir, direction }).args;
  const local = request.destinationDir;
  assert.throws(() => parse(['data/model.bin','./data/model.bin'], 'release', 'upload'), /绝对路径/);
  assert.throws(() => parse(['item', '/other'], local), /绝对路径/);
  assert.throws(() => parse('/item', 'downloads'), /绝对路径/);
  assert.throws(() => parse('item', '/release', 'upload'), /绝对路径/);
  assert.throws(() => parse(local, 'C:\\release', 'upload'), /绝对路径/);
  assert.throws(() => parse('/item', local + '\0'), /NUL/);
  assert.throws(() => parse(['/data/file','/data/tmp/../file/'], local), /重复/);
  assert.throws(() => parse([local, local + '/./'], '/release', 'upload'), /重复/);
  assert.deepEqual(parse(['/data/A','/data/a'], local).source, ['/data/A','/data/a']);
  assert.equal(parse(local, '/release', 'upload').source, local);
  if (process.platform === 'win32') {
    for (const value of ['C:relative', '\\relative', '/relative', '\\\\server']) {
      assert.throws(() => parse('/item', value), /绝对路径/);
    }
    const unc = '\\\\server\\share\\中文 文件';
    assert.equal(parse(unc, '/release', 'upload').source, unc);
    assert.throws(() => parse(['C:\\data\\A', 'c:/DATA/a'], '/release', 'upload'), /重复/);
  } else {
    assert.deepEqual(parse(['/A', '/a'], '/release', 'upload').source, ['/A', '/a']);
  }
});

function fixture() {
  const service = new SshService(() => {}, 'unused');
  const started: string[] = [];
  const release: Array<() => void> = [];
  for (const id of ['a', 'b', 'c']) service['sessions'].set(id, { id, profile: { name: id } } as any);
  service['openClient'] = async session => {
    started.push(session.id);
    await new Promise<void>(resolve => release.push(resolve));
    throw new Error('simulated disconnect');
  };
  return { service, started, release };
}

test('manual and MCP share slots, cancellation never opens a queued connection and failures unblock the next job', async () => {
  const { service, started, release } = fixture();
  const a = service.transfer(request);
  service.transfer(request, 'mcp');
  const queued = service.transfer(request);
  const cancelled = service.transfer(request);
  for (const sessionId of ['b', 'b', 'c']) service.transfer({ ...request, sessionId });
  assert.deepEqual(started, ['a','a','b','b']);
  service.cancelTransfer(cancelled);
  assert.equal(service.readTransfer(cancelled).state, 'cancelled');
  release.shift()!();
  assert.equal((await service.waitTransfer({transferId:a, requestId:'w', timeoutMs:1000})).state, 'failed');
  assert.equal(started[4], 'a');
  assert.equal(service.readTransfer(queued).origin, 'manual');
  service.cancelTransfer(queued);
  while (release.length) { release.shift()!(); await new Promise(resolve => setImmediate(resolve)); }
  assert.deepEqual(started, ['a','a','b','b','a','c']);
  assert.equal(service['jobs'].size, 0);
});

test('a paused queue accepts a validated MCP batch, queued tasks can be cancelled before resume', async () => {
  const { service, started, release } = fixture();
  service.pauseTransfers(true);
  assert.throws(() => parseMcpCall('transfer_file', {...request, source:[]}));
  assert.throws(() => parseMcpCall('transfer_file', {...request, source:['/a','/a']}));
  assert.throws(() => parseMcpCall('transfer_file', {...request, source:['/a','x\0y']}));
  const { args } = parseMcpCall('transfer_file', {...request, source:['/a','/b','/c']});
  const ids = service.transferBatch(args);
  assert.equal(started.length, 0);
  assert.deepEqual(ids.map(id=>service.readTransfer(id).source), ['/a','/b','/c']);
  assert.ok(ids.every(id=>service.readTransfer(id).origin === 'mcp'));
  service.cancelTransfer(ids[0]);
  service.pauseTransfers(false);
  assert.deepEqual(started, ['a','a']);
  release.forEach(done=>done());
});

test('queued jobs never evict the most recent 200 results, even in reverse finish order', () => {
  const { service } = fixture();
  service.pauseTransfers(true);
  const ids = Array.from({ length: 202 }, () => service.transfer(request, 'mcp'));
  service.cancelTransfer(ids[201]);
  assert.equal(service.readTransfer(ids[201]).state, 'cancelled');
  for (let i = 200; i > 0; --i) service.cancelTransfer(ids[i]);
  assert.equal(service.listTransfers({}).length, 201);
  assert.throws(() => service.readTransfer(ids[201]), /已过期/);
  assert.equal(service.readTransfer(ids[1]).state, 'cancelled');
  assert.equal(service.readTransfer(ids[0]).state, 'queued');
  service.cancelTransfer(ids[0]);
  assert.equal(service.listTransfers({}).length, 200);
});
