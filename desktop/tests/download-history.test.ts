import test from 'node:test';
import assert from 'node:assert/strict';
import type { TransferInfo } from '../src/shared/types';
import { updateTransferRows } from '../src/renderer/download-history';
import { downloadHistoryEnabled, readDownloadHistory, saveDownloadHistory } from '../src/renderer/download-history';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

const completed: TransferInfo = {
  id: 'download-1', sessionId: 'secret-session', direction: 'download', state: 'completed',
  source: '/secret-remote/file', name: 'secret-display', sourceName: 'secret-server',
  destination: 'D:\\下载\\报告 1.txt', done: 42, total: 42, origin: 'mcp', mode: 'archive',
};

test('history starts disabled, supports enabled empty lists and removes its cache when disabled', () => {
  const store = memoryStorage();
  assert.equal(downloadHistoryEnabled(store), false);
  assert.deepEqual(readDownloadHistory(store), []);
  saveDownloadHistory(true, [], store);
  assert.equal(downloadHistoryEnabled(store), true);
  saveDownloadHistory(true, [completed], store);
  saveDownloadHistory(false, [completed], store);
  assert.equal(store.values.size, 0);
  assert.equal(downloadHistoryEnabled(store), false);
  assert.deepEqual(readDownloadHistory(store), []);
});

test('only completed downloads are restored and sensitive transfer details never enter storage', () => {
  const store = memoryStorage();
  const extra = { ...completed, error: 'secret-error', password: 'secret-password', payload: 'secret-task' };
  saveDownloadHistory(true, [
    { ...completed, id: 'other', direction: 'server' }, { ...completed, id: 'up', direction: 'upload' },
    { ...completed, id: 'active', state: 'transferring' }, { ...completed, id: 'bad', state: 'failed' },
    extra, { ...completed, id: 'empty', destination: '/tmp/empty', total: 0, done: 0 },
  ], store);
  assert.doesNotMatch([...store.values.values()].join(''), /secret/);
  const rows = readDownloadHistory(store);
  assert.deepEqual(rows.map(row => row.name), ['报告 1.txt', 'empty']);
  assert.deepEqual(rows[0], {
    id: 'download-1', sessionId: '', source: '', direction: 'download', state: 'completed',
    name: '报告 1.txt', destination: completed.destination, total: 42, done: 42, mode: 'archive', origin: 'mcp',
  });
});

test('history takes the first 100 unique valid downloads in newest-first display order', () => {
  const store = memoryStorage();
  const rows = Array.from({ length: 125 }, (_, i) => ({ ...completed, id: String(125 - i) }));
  saveDownloadHistory(true, [rows[0], ...rows], store);
  assert.deepEqual(readDownloadHistory(store).map(row => row.id), rows.slice(0, 100).map(row => row.id));
});

test('a slow first download finishing after 100 later ones survives restart and duplicate events', () => {
  const store = memoryStorage();
  let rows: TransferInfo[] = [{ ...completed, id: 'slow', state: 'transferring' }];
  for (let i = 0; i < 100; i++) rows = updateTransferRows(rows, { ...completed, id: String(i) });
  rows = updateTransferRows(rows, { ...completed, id: 'slow' });
  rows = updateTransferRows(rows, { ...completed, id: '0' });
  saveDownloadHistory(true, rows, store);
  const restored = readDownloadHistory(store);
  assert.equal(restored.length, 100);
  assert.equal(restored[0].id, 'slow');
  assert.equal(restored[99].id, '1');
});

test('untrusted records cannot restore unsafe paths, invalid metadata or a live session', () => {
  const store = memoryStorage();
  saveDownloadHistory(true, [completed], store);
  const [key, json] = [...store.values][0];
  const valid = JSON.parse(json)[0];
  const unsafe = ['relative', 'C:relative', '\\rooted', '\\\\server\\share\\a', '//server/share/a',
    '\\\\?\\C:\\x', '\\\\.\\pipe\\x', 'file:///etc/a', '/', '/tmp/../x', '/tmp/./x', '/tmp/\0x',
    'C:/a/../b', 'C:\\a\\NUL.txt', 'D:\\foo:stream', 'D:\\a\\b. ', '/tmp/' + 'a'.repeat(4096)];
  store.setItem(key, JSON.stringify([
    ...unsafe.map((destination, i) => ({ ...valid, id: 'path-' + i, destination })),
    null, { ...valid, id: 42 }, { ...valid, id: 'bad-total', total: -1 }, { ...valid, id: 'bad-mode', mode: 'run' },
    { ...valid, id: 'bad-state', state: 'queued' }, { ...valid, id: 'bad-origin', origin: 'invalid' },
    { ...valid, sessionId: 'active', source: 'private', error: 'unauthorized' },
  ]));
  const rows = readDownloadHistory(store);
  assert.deepEqual(rows.map(row => row.id), [completed.id]);
  assert.equal(rows[0].sessionId, '');
  assert.equal(rows[0].source, '');
  assert.equal(rows[0].error, undefined);
});

test('malformed or unavailable storage cannot break startup or transfer updates', () => {
  const store = memoryStorage();
  for (const raw of ['{', 'null', '{}', '[' + ' '.repeat(2 ** 20) + ']']) {
    store.getItem = () => raw;
    assert.equal(downloadHistoryEnabled(store), false);
    assert.deepEqual(readDownloadHistory(store), []);
  }
  const deny = () => { throw new Error('storage unavailable'); };
  const blocked = { getItem: deny, setItem: deny, removeItem: deny };
  assert.deepEqual(readDownloadHistory(blocked), []);
  assert.equal(downloadHistoryEnabled(blocked), false);
  assert.doesNotThrow(() => saveDownloadHistory(true, [completed], blocked));
  assert.doesNotThrow(() => saveDownloadHistory(false, [], blocked));
});
