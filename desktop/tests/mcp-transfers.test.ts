import test from 'node:test';
import assert from 'node:assert/strict';
import { SshService } from '../src/main/ssh-service';
import type { TransferInfo } from '../src/shared/types';

function fixture() {
  const service = new SshService(() => {}, 'unused-test-only');
  const record = (id: string, changes: Partial<TransferInfo> = {}) => service['transferEvent']({
    id, sessionId: 'a', name: id, direction: 'upload', source: id, destination: '/tmp/' + id,
    state: 'transferring', done: 10, total: 100, ...changes,
  });
  const wait = (transferId: string, requestId = 'request', timeoutMs = 1000) =>
    service.waitTransfer({ transferId, requestId, timeoutMs });
  return { service, record, wait };
}

test('listTransfers finds both endpoints and keeps creation order when progress changes', () => {
  const { service, record } = fixture();
  assert.deepEqual(service.listTransfers({}), []);
  record('first');
  record('cross', { direction: 'server', targetSessionId: 'b' });
  record('last', { sessionId: 'c', direction: 'download', state: 'completed' });
  record('first', { done: 40 });
  const list = service.listTransfers({});
  assert.deepEqual(list.map(info => info.id), ['last', 'cross', 'first']);
  assert.deepEqual(service.listTransfers({ sessionId: 'a' }).map(info => info.id), ['cross', 'first']);
  assert.deepEqual(service.listTransfers({ sessionId: 'b' }).map(info => info.id), ['cross']);
  list[2].done = 0;
  assert.equal(service.readTransfer('first').done, 40);
});

test('waitTransfer only wakes for the requested transfer in a terminal state, including late callers', async () => {
  const { service, record, wait } = fixture();
  await assert.rejects(wait('missing'), /不存在|过期/);
  for (const state of ['completed', 'failed', 'cancelled'] as const) {
    record(state);
    const pending = wait(state);
    record('other', { state: 'completed' });
    record(state, { state: 'checking', done: 100 });
    record(state, { state });
    const expected = { ...service.readTransfer(state), timedOut: false };
    assert.deepEqual(await pending, expected);
    assert.deepEqual(await wait(state), expected);
  }
});

test('timeout returns the latest progress and cancelling a single waiter does not stop a transfer', async () => {
  const { service, record, wait } = fixture();
  record('active');
  const remaining = wait('active', 'remaining');
  const cancelled = wait('active', 'cancel');
  service.cancelBridgeExec('cancel');
  await assert.rejects(cancelled, /取消/);
  const short = wait('active', 'short', 100);
  record('active', { done: 75 });
  assert.deepEqual(await short, { ...service.readTransfer('active'), timedOut: true });
  record('active', { state: 'completed', done: 100 });
  assert.deepEqual(await remaining, { ...service.readTransfer('active'), timedOut: false });
});

test('a result reaches waiters and remains queryable until 200 newer results finish', async () => {
  const { service, record, wait } = fixture();
  record('first');
  const pending = wait('first');
  for (let i = 0; i < 200; i++) record(String(i));
  record('first', { state: 'completed', done: 100 });
  assert.equal((await pending).state, 'completed');
  assert.equal(service.readTransfer('first').state, 'completed');
  assert.equal(service.listTransfers({}).length, 201);
  for (let i = 0; i < 200; i++) record(String(i), { state: 'completed', done: 100 });
  assert.throws(() => service.readTransfer('first'), /过期/);
  assert.equal(service.listTransfers({}).length, 200);
});

test('duplicate request IDs cannot orphan a waiter and shutdown immediately releases waits', async () => {
  const { service, record, wait } = fixture();
  record('active');
  const pending = wait('active');
  await assert.rejects(wait('active'), /重复/);
  service.shutdown();
  await assert.rejects(pending, /取消/);
});
