import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Client, type SFTPWrapper } from 'ssh2';
import { performSftpTransfer, sftpCall } from '../src/main/sftp-transfer';
import { createTransferHash } from '../src/main/transfer-hash-probe';
import type { TransferInfo, TransferRequest } from '../src/shared/types';

const readyFile = process.env.GOOESHELL_SFTP_TEST_READY;
test('real SSH/SFTP transfers with verified resume and no overwrite', { skip: readyFile ? false : 'Set GOOESHELL_SFTP_TEST_READY to a disposable loopback fixture readiness file', timeout: 90_000 }, async t => {
  const values = Object.fromEntries((await fs.readFile(readyFile!, 'utf8')).trim().split(/\r?\n/).map(line => { const split = line.indexOf('='); return [line.slice(0, split), line.slice(split + 1)]; }));
  assert.equal(values.fixture, 'gooeshell-sftp-v1');
  assert.equal(values.host, '127.0.0.1');
  assert.ok(path.basename(values.root).startsWith('gooeshell-sftp-test-'));
  assert.equal(await fs.readFile(path.join(values.root, 'fixture.token'), 'utf8'), values.token);
  const client = new Client();
  client.on('error', () => {});
  t.after(() => client.destroy());
  await new Promise<void>((resolve, reject) => {
    client.once('ready', resolve).once('error', reject).connect({ host: values.host, port: Number(values.port), username: values.username, password: values.password,
      hostVerifier: (key: Buffer) => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}` === values.fingerprint,
    });
  });
  const sftp = await sftpCall<SFTPWrapper>(cb => client.sftp(cb));
  const transferHash = createTransferHash(sftp, client);
  const caseName = randomUUID();
  const local = path.join(values.root, 'local', caseName);
  const remote = path.join(values.root, 'remote', caseName);
  await fs.mkdir(local); await fs.mkdir(remote);
  const bytes = randomBytes(256 * 1024 + 321);
  const transfer = async (direction: 'upload' | 'download', name: string, options: { resume?: boolean; abortAt?: number; onProgress?: (info: TransferInfo) => void } = {}) => {
    const request: TransferRequest = { sessionId: 'fixture', direction, source: direction === 'upload' ? path.join(local, name) : `/${caseName}/${name}`, destinationDir: direction === 'upload' ? `/${caseName}` : local, resume: options.resume ?? true };
    const info: TransferInfo = { id: randomUUID(), sessionId: 'fixture', direction, name, source: request.source, destination: request.destinationDir, state: 'queued', total: 0, done: 0 };
    const abort = new AbortController();
    try {
      await performSftpTransfer(sftp, request, info, abort.signal, () => {
        if (info.state !== 'transferring') assert.equal(info.bytesPerSecond, undefined);
        else if (info.bytesPerSecond !== undefined) assert.ok(Number.isFinite(info.bytesPerSecond) && info.bytesPerSecond >= 0);
        options.onProgress?.({ ...info });
        if (options.abortAt !== undefined && info.done >= options.abortAt) abort.abort();
      }, 'fixture', transferHash);
    } finally { assert.equal(info.bytesPerSecond, undefined); }
    return info;
  };
  await t.test('upload and download preserve exact contents', async () => {
    await fs.writeFile(path.join(local, 'upload.bin'), bytes);
    const uploaded = await transfer('upload', 'upload.bin');
    assert.equal(uploaded.done, bytes.length);
    assert.deepEqual(await fs.readFile(path.join(remote, 'upload.bin')), bytes);
    await fs.writeFile(path.join(remote, 'download.bin'), bytes);
    await transfer('download', 'download.bin');
    assert.deepEqual(await fs.readFile(path.join(local, 'download.bin')), bytes);
  });
  await t.test('both directions resume only after comparing every prefix byte', async () => {
    await fs.writeFile(path.join(local, 'resume-up.bin'), bytes);
    await fs.writeFile(path.join(remote, 'resume-up.bin.gooeshell.part'), bytes.subarray(0, 70_031));
    await transfer('upload', 'resume-up.bin');
    assert.deepEqual(await fs.readFile(path.join(remote, 'resume-up.bin')), bytes);
    await fs.writeFile(path.join(remote, 'resume-down.bin'), bytes);
    await fs.writeFile(path.join(local, 'resume-down.bin.gooeshell.part'), bytes.subarray(0, 131_123));
    await transfer('download', 'resume-down.bin');
    assert.deepEqual(await fs.readFile(path.join(local, 'resume-down.bin')), bytes);
  });
  await t.test('upload checks bytes at the partial pathname after the writer closes', async () => {
    const name = 'replaced.bin', partial = path.join(remote, name + '.gooeshell.part');
    const data = bytes.subarray(0, 128 * 1024), replacement = Buffer.from(data);
    replacement[0] ^= 0xff;
    await fs.writeFile(path.join(local, name), data);
    const close = sftp.close;
    let replaced = false;
    sftp.close = (handle, callback) => close.call(sftp, handle, error => {
      if (error || replaced) return callback(error);
      replaced = true;
      void fs.writeFile(partial, replacement).then(() => callback(), callback);
    });
    try { await assert.rejects(transfer('upload', name), /不一致/); }
    finally { sftp.close = close; }
    await assert.rejects(fs.stat(path.join(remote, name)), { code: 'ENOENT' });
    assert.deepEqual(await fs.readFile(partial), replacement);
  });
  await t.test('a linked download partial leaves the other file intact', async () => {
    const name = 'linked.bin', keep = path.join(local, 'keep.bin'), prefix = bytes.subarray(0, 1024);
    await fs.writeFile(path.join(remote, name), bytes);
    await fs.writeFile(keep, prefix);
    await fs.link(keep, path.join(local, name + '.gooeshell.part'));
    await assert.rejects(transfer('download', name), /硬链接/);
    await assert.rejects(fs.stat(path.join(local, name)), { code: 'ENOENT' });
    assert.deepEqual(await fs.readFile(keep), prefix);
  });
  await t.test('upload and download speed exclude a nearly complete resume prefix and verification reads', async () => {
    const prefix = bytes.length - 256;
    for (const direction of ['upload', 'download'] as const) {
      const name = `speed-resume-${direction}.bin`;
      const sourceRoot = direction === 'upload' ? local : remote;
      const targetRoot = direction === 'upload' ? remote : local;
      await fs.writeFile(path.join(sourceRoot, name), bytes);
      await fs.writeFile(path.join(targetRoot, `${name}.gooeshell.part`), bytes.subarray(0, prefix));
      const samples: TransferInfo[] = [];
      await transfer(direction, name, { onProgress: info => samples.push(info) });
      const moving = samples.filter(info => info.state === 'transferring');
      assert.equal(moving[0].done, prefix);
      assert.equal(moving[0].bytesPerSecond, 0);
      assert.ok(moving.some(info => (info.bytesPerSecond ?? 0) > 0));
      assert.ok(moving.every(info => (info.bytesPerSecond ?? 0) <= 2560));
      assert.ok(samples.filter(info => info.state === 'checking').every(info => info.bytesPerSecond === undefined));
    }
  });
  await t.test('an unanswered upload acknowledgement decays the live rate to zero until progress resumes', { timeout: 10_000 }, async () => {
    const name = 'stalled-speed.bin';
    await fs.writeFile(path.join(local, name), bytes);
    const originalWrite = sftp.write;
    let writes = 0, delay: ReturnType<typeof setTimeout> | undefined;
    const samples: TransferInfo[] = [];
    sftp.write = (handle, buffer, offset, length, position, callback) => {
      const index = ++writes;
      originalWrite.call(sftp, handle, buffer, offset, length, position, error => {
        if (index === 2 && !error) delay = setTimeout(() => callback(error), 2300);
        else callback(error);
      });
    };
    try {
      await transfer('upload', name, { onProgress: info => samples.push(info) });
    } finally { clearTimeout(delay); sftp.write = originalWrite; }
    const waiting = samples.filter(info => info.state === 'transferring' && info.done === 64 * 1024);
    assert.ok(waiting.some(info => (info.bytesPerSecond ?? 0) > 0));
    assert.ok(waiting.some(info => info.bytesPerSecond === 0));
    assert.ok(samples.some(info => info.done > 64 * 1024 && (info.bytesPerSecond ?? 0) > 0));
    assert.deepEqual(await fs.readFile(path.join(remote, name)), bytes);
  });
  await t.test('mismatch preserves partial contents and never publishes', async () => {
    for (const direction of ['upload', 'download'] as const) {
      const name = `mismatch-${direction}.bin`;
      const sourceRoot = direction === 'upload' ? local : remote;
      const targetRoot = direction === 'upload' ? remote : local;
      await fs.writeFile(path.join(sourceRoot, name), bytes);
      const wrong = Buffer.from(bytes.subarray(0, 80_000)); wrong[70_321] ^= 0xff;
      await fs.writeFile(path.join(targetRoot, `${name}.gooeshell.part`), wrong);
      await assert.rejects(transfer(direction, name), /不一致/);
      assert.deepEqual(await fs.readFile(path.join(targetRoot, `${name}.gooeshell.part`)), wrong);
      await assert.rejects(fs.stat(path.join(targetRoot, name)), { code: 'ENOENT' });
    }
  });
  await t.test('existing destination survives and resume=false preserves part', async () => {
    for (const direction of ['upload', 'download'] as const) {
      const name = `existing-${direction}.bin`;
      const sourceRoot = direction === 'upload' ? local : remote;
      const targetRoot = direction === 'upload' ? remote : local;
      await fs.writeFile(path.join(sourceRoot, name), bytes);
      await fs.writeFile(path.join(targetRoot, name), 'keep me');
      await assert.rejects(transfer(direction, name), /已存在/);
      assert.equal(await fs.readFile(path.join(targetRoot, name), 'utf8'), 'keep me');
      const partialName = `noresume-${direction}.bin`;
      await fs.writeFile(path.join(sourceRoot, partialName), bytes);
      await fs.writeFile(path.join(targetRoot, `${partialName}.gooeshell.part`), bytes.subarray(0, 87));
      await assert.rejects(transfer(direction, partialName, { resume: false }), /校验后续传/);
      assert.deepEqual(await fs.readFile(path.join(targetRoot, `${partialName}.gooeshell.part`)), bytes.subarray(0, 87));
    }
  });
  await t.test('cancelled upload retains a reusable partial', async () => {
    await fs.writeFile(path.join(local, 'cancel.bin'), bytes);
    await assert.rejects(transfer('upload', 'cancel.bin', { abortAt: 64 * 1024 }), /已取消/);
    await assert.rejects(fs.stat(path.join(remote, 'cancel.bin')), { code: 'ENOENT' });
    assert.ok((await fs.stat(path.join(remote, 'cancel.bin.gooeshell.part'))).size >= 64 * 1024);
    await transfer('upload', 'cancel.bin');
    assert.deepEqual(await fs.readFile(path.join(remote, 'cancel.bin')), bytes);
  });
  await t.test('recursive directories include empty folders and Unicode names', async () => {
    await fs.mkdir(path.join(local, '树', 'empty'), { recursive: true });
    await fs.writeFile(path.join(local, '树', '空 格.txt'), '你好，gooeshell');
    await transfer('upload', '树');
    assert.equal(await fs.readFile(path.join(remote, '树', '空 格.txt'), 'utf8'), '你好，gooeshell');
    assert.ok((await fs.stat(path.join(remote, '树', 'empty'))).isDirectory());
  });
  await t.test('a directory retry checks the published file and resumes the interrupted second file', async () => {
    for (const direction of ['upload', 'download'] as const) {
      const name = `batch-${direction}`;
      const source = path.join(direction === 'upload' ? local : remote, name);
      const target = path.join(direction === 'upload' ? remote : local, name);
      await fs.mkdir(source);
      for (const file of ['a', 'b']) await fs.writeFile(path.join(source, file), bytes);
      await assert.rejects(transfer(direction, name, { abortAt: bytes.length + 64 * 1024 }), /已取消/);
      const entries = await fs.readdir(target);
      assert.equal(entries.filter(file => file.endsWith('.gooeshell.part')).length, 1);
      const published = path.join(target, entries.find(file => file === 'a' || file === 'b')!);
      const before = await fs.stat(published);
      const result = await transfer(direction, name);
      assert.equal(result.done, 2 * bytes.length);
      assert.equal((await fs.stat(published)).ino, before.ino);
      assert.deepEqual((await fs.readdir(target)).sort(), ['a', 'b']);
      for (const file of ['a', 'b']) assert.deepEqual(await fs.readFile(path.join(target, file)), bytes);
    }
  });
  await t.test('connection loss during cancellation settles instead of hanging cleanup', { timeout: 5_000 }, async () => {
    const source = path.join(local, 'disconnect.bin');
    await fs.writeFile(source, bytes);
    const request: TransferRequest = { sessionId: 'fixture', direction: 'upload', source, destinationDir: `/${caseName}`, resume: true };
    const info: TransferInfo = { id: randomUUID(), sessionId: 'fixture', direction: 'upload', name: 'disconnect.bin', source, destination: request.destinationDir, state: 'queued', total: 0, done: 0 };
    const abort = new AbortController();
    await assert.rejects(performSftpTransfer(sftp, request, info, abort.signal, () => {
      if (info.done >= 64 * 1024) { abort.abort(); client.destroy(); }
    }, 'fixture'));
    assert.ok((await fs.stat(path.join(remote, 'disconnect.bin.gooeshell.part'))).size > 0);
    await assert.rejects(fs.stat(path.join(remote, 'disconnect.bin')), { code: 'ENOENT' });
  });
});
