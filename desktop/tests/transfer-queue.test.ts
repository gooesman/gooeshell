import test from 'node:test';
import assert from 'node:assert/strict';
import { SshService } from '../src/main/ssh-service';
import { parseMcpCall } from '../src/main/mcp-tools';

const request = { sessionId: 'a', direction: 'download' as const, destinationDir: '/downloads', source: '/item', resume: true };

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
