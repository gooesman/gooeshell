import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LOG_READ_PYTHON } from '../src/main/bridge-log';

const python = process.env.GOOESHELL_TEST_PYTHON || (process.platform === 'win32' ? undefined : 'python3');
test('read_log keeps a partial UTF-8 character at EOF for the next append', {
  skip: !python && 'Set GOOESHELL_TEST_PYTHON to a Python 3 executable',
}, t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gooeshell-log-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const file = path.join(root, 'follow.log');
  // This fixture only opens its own regular file. Windows lacks the POSIX open flags.
  const source = (process.platform === 'win32' ? 'import os\nos.O_NOFOLLOW=os.O_NONBLOCK=0\n' : '') + LOG_READ_PYTHON;
  const read = (offset=0, cursor?:string, maxBytes=16384) => {
    const input = JSON.stringify({path:file,offset,cursor,maxBytes}) + '\n';
    const value = JSON.parse(execFileSync(python!, ['-I','-B','-c',source], {input,encoding:'utf8',timeout:5000,windowsHide:true}));
    return {...value,output:Buffer.from(value.data,'base64').toString('utf8')};
  };
  const bytes = Buffer.from('前中😀后');
  writeFileSync(file, bytes.subarray(0,4));
  const first = read();
  assert.equal(first.output,'前');assert.equal(first.nextOffset,3);assert.equal(first.eof,true);
  writeFileSync(file, bytes.subarray(4,8), {flag:'a'});
  const second = read(first.nextOffset,first.cursor);
  assert.equal(second.output,'中');assert.equal(second.reset,false);assert.equal(second.nextOffset,6);
  writeFileSync(file, bytes.subarray(8), {flag:'a'});
  const third = read(second.nextOffset,second.cursor,1);
  assert.equal(third.output,'😀');assert.equal(third.nextOffset,10);assert.equal(third.eof,false);
  assert.equal(read(third.nextOffset,third.cursor).output,'后');
  writeFileSync(file, Buffer.from([0xff,0xe4]));
  const reset = read(third.nextOffset,third.cursor);
  assert.equal(reset.reset,true);assert.equal(reset.output,'\uFFFD');assert.equal(reset.nextOffset,1);
});
