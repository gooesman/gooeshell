import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Terminal } from '@xterm/xterm';
import { searchScrollback } from '../src/renderer/terminal-scrollback';

async function buffer(t: TestContext, text: string, cols = 40) {
  const terminal = new Terminal({ cols, rows: 4, scrollback: 10_000 });
  t.after(() => terminal.dispose());
  await new Promise<void>(resolve => terminal.write(text, resolve));
  return terminal.buffer.active;
}

test('scrollback search uses display cells for Chinese, combined characters and literal punctuation', async t => {
  const screen = await buffer(t, '中e\u0301文 [F.*] + [f.*]');
  const hits = await searchScrollback(screen, '[f.*]', 10);
  assert.deepEqual(hits.map(hit => [hit.column, hit.endColumn, hit.text]), [[6, 11, '[F.*]'], [14, 19, '[f.*]']]);
  assert.equal((await searchScrollback(screen, 'e\u0301文', 1))[0].endColumn, 5);
});

test('wrapped full-width text joins without the padding cell and hard line breaks remain searchable', async t => {
  const screen = await buffer(t, '12345中文\r\n输出\r\nEND', 6);
  const [hit] = await searchScrollback(screen, '5中文\r\n输出', 1);
  assert.deepEqual([hit.row, hit.column, hit.endRow, hit.endColumn], [0, 4, 2, 4]);
  assert.equal(hit.text, '5中文\n输出');
  assert.deepEqual(await searchScrollback(screen, '中文输出', 1), []);
  const full = await buffer(t, 'ab中文字符', 6);
  const [split] = await searchScrollback(full, '文字', 1);
  assert.deepEqual([split.row, split.column, split.endRow, split.endColumn], [0, 4, 1, 2]);
});

test('search reaches the retained scrollback, bounds frequent matches and abandons stale scans', async t => {
  const screen = await buffer(t, 'expired\r\n' + 'log\r\n'.repeat(10_100) + '最近一条');
  assert.equal((await searchScrollback(screen, '最近一条', 1))[0].row, screen.length - 1);
  assert.deepEqual(await searchScrollback(screen, 'expired', 1), []);
  assert.equal((await searchScrollback(screen, 'log', 41)).length, 41);
  assert.deepEqual(await searchScrollback(screen, 'log', 41, AbortSignal.abort()), []);
});
