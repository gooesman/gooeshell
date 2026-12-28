import { constants, promises as fs, type Stats as LocalStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { SFTPWrapper, Stats } from 'ssh2';
import type { TransferInfo, TransferRequest } from '../shared/types';
import { TransferProgress } from './transfer-speed';
import type { RemoteTransferHash } from './remote-transfer-hash';

const CHUNK = 64 * 1024;
const DOWNLOAD_CONCURRENCY = 16;
const VERIFY_CONCURRENCY = 32;
const HASH_CHUNK = 1024 * 1024;
const MAX_ENTRIES = 50_000;
const activeTargets = new Set<string>();
const closedSftp = new WeakSet<SFTPWrapper>();
const trackedSftp = new WeakSet<SFTPWrapper>();

export function trackSftp(sftp: SFTPWrapper): void {
  if (trackedSftp.has(sftp)) return;
  trackedSftp.add(sftp);
  sftp.once('end', () => closedSftp.add(sftp));
  sftp.once('close', () => closedSftp.add(sftp));
}

export function isSftpClosed(sftp: SFTPWrapper): boolean { return closedSftp.has(sftp); }

function cancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('已取消，未完成的 .gooeshell.part 文件已保留');
}

export function sftpCall<T>(invoke: (callback: (error: Error | undefined | null, value: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => invoke((error, value) => error ? reject(error) : resolve(value)));
}

export async function remoteStat(sftp: SFTPWrapper, remote: string): Promise<Stats | undefined> {
  if (isSftpClosed(sftp)) throw new Error('SFTP 连接已关闭');
  try { return await sftpCall<Stats>(cb => sftp.lstat(remote, cb)); }
  catch (error) { if ((error as { code?: number }).code === 2) return undefined; throw error; }
}

function validateSize(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('文件大小超过当前客户端可安全处理的范围');
  return value;
}

function entryName(name: string, local = false): string {
  if (!name || name === '.' || name === '..' || /[\0/]/.test(name)) throw new Error('服务器返回无效文件名');
  if (local && process.platform === 'win32' && (/[<>:"\\|?*]/.test(name) || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name))) {
    throw new Error(`此远程文件名无法安全保存到 Windows：${JSON.stringify(name)}`);
  }
  return name;
}

async function localStat(name: string): Promise<LocalStats | undefined> {
  try { return await fs.lstat(name); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

export async function remoteClose(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
  // ssh2 silently queues requests submitted after channel EOF. Never enqueue cleanup
  // on a dead channel, or a cancelled job could retain its local file handle forever.
  if (isSftpClosed(sftp)) return;
  await new Promise<void>((resolve, reject) => {
    const ended = () => { cleanup(); resolve(); };
    const cleanup = () => { sftp.removeListener('end', ended); sftp.removeListener('close', ended); };
    sftp.once('end', ended); sftp.once('close', ended);
    try { sftp.close(handle, error => { cleanup(); error ? reject(error) : resolve(); }); }
    catch (error) { cleanup(); reject(error); }
  });
}

async function remoteRead(sftp: SFTPWrapper, handle: Buffer, buffer: Buffer, position: number, length: number, transferred?: (bytes: number) => void, signal?: AbortSignal): Promise<number> {
  let received = 0;
  while (received < length) {
    if (signal) cancelled(signal);
    if (isSftpClosed(sftp)) throw new Error('文件连接已断开，未完成的 .gooeshell.part 文件已保留');
    const count = await new Promise<number>((resolve, reject) => {
      sftp.read(handle, buffer, received, length - received, position + received,
        (error, bytesRead) => error ? reject(error) : resolve(bytesRead));
    });
    if (count === 0) break;
    received += count;
    transferred?.(count);
  }
  return received;
}

async function localRead(handle: FileHandle, buffer: Buffer, position: number, length: number): Promise<number> {
  let received = 0;
  while (received < length) {
    const { bytesRead } = await handle.read(buffer, received, length - received, position + received);
    if (bytesRead === 0) break;
    received += bytesRead;
  }
  return received;
}

async function localWrite(handle: FileHandle, buffer: Buffer, position: number, length: number): Promise<void> {
  let written = 0;
  while (written < length) {
    const { bytesWritten } = await handle.write(buffer, written, length - written, position + written);
    if (bytesWritten === 0) throw new Error('本地文件写入没有取得进展');
    written += bytesWritten;
  }
}

function checkPartialLinks(stat: LocalStats): void {
  if (stat.nlink > 1) throw new Error('本地 .part 与其他文件存在硬链接，已停止下载，请检查断点或改用新目标');
}

type PausePoint = (bytes?: number) => Promise<void> | undefined;
async function downloadContents(
  local: FileHandle, sftp: SFTPWrapper, remote: Buffer, offset: number, size: number,
  signal: AbortSignal, transferred: (bytes: number) => void, committed: (position: number) => void, pausePoint?: PausePoint, limited?: () => boolean,
): Promise<void> {
  type Slot = { position: number; length: number; buffer: Buffer; ready: Promise<void> };
  const pending: Slot[] = [], stop = new AbortController();
  const reading = AbortSignal.any([signal, stop.signal]);
  let next = offset, failure: unknown, failed = false;
  const fail = (error: unknown) => {
    if (!failed) { failed = true; failure = error; stop.abort(error); }
  };
  const enqueue = (buffer: Buffer) => {
    const position = next, length = Math.min(CHUNK, size - next);
    next += length;
    // Attach the rejection handler immediately: a later read can fail before
    // an earlier (slower) read has reached the ordered writer.
    const ready = remoteRead(sftp, remote, buffer, position, length, transferred, reading)
      .then(count => { if (count !== length) throw new Error('远程源文件提前结束，保留 .part'); })
      .catch(fail);
    pending.push({ position, length, buffer, ready });
  };
  try {
    cancelled(signal);
    // Reuse exactly these slots. A slow first read cannot accumulate an
    // unbounded reorder queue: new reads wait for an ordered local commit.
    let spare: Buffer | undefined;
    while (pending.length || next < size) {
      // When limited, reserve a chunk before requesting it, not after a full read-ahead window.
      if (!pending.length) {
        if (limited?.()) {
          await pausePoint?.(Math.min(CHUNK, size - next));
          cancelled(signal);
          checkPartialLinks(await local.stat());
          enqueue(spare ?? Buffer.allocUnsafe(CHUNK));
        } else {
          for (let index = 0; index < DOWNLOAD_CONCURRENCY && next < size; index++) enqueue(Buffer.allocUnsafe(CHUNK));
        }
      }
      const slot = pending.shift()!;
      await slot.ready;
      const paused = pausePoint?.();
      if (paused) {
        await paused;
        cancelled(signal);
        checkPartialLinks(await local.stat());
      }
      cancelled(signal);
      if (failed) throw failure;
      await localWrite(local, slot.buffer, slot.position, slot.length);
      committed(slot.position + slot.length);
      cancelled(signal);
      if (!failed && next < size && !limited?.()) enqueue(slot.buffer);
      else spare = slot.buffer;
    }
    if (failed) throw failure;
  } catch (error) { fail(error); throw error; }
  finally {
    // No local writes happen out of order, including on cancellation or read
    // failure. The retained .part therefore stays a resumable contiguous prefix.
    // Drain before closing the remote handle or reusing any in-flight buffer.
    await Promise.all(pending.map(slot => slot.ready));
  }
}

async function compare(
  local: FileHandle, sftp: SFTPWrapper, remote: Buffer, length: number,
  signal: AbortSignal, update: (done: number) => void,
): Promise<void> {
  let next = 0, done = 0, failed = false;
  // Fixed slots bound memory to 4 MiB and overlap network round trips. Always
  // drain active reads before the caller closes either file handle on failure.
  const results = await Promise.allSettled(Array.from({ length: Math.min(VERIFY_CONCURRENCY, Math.ceil(length / CHUNK)) }, async () => {
    const left = Buffer.allocUnsafe(CHUNK), right = Buffer.allocUnsafe(CHUNK);
    try {
      while (!failed && next < length) {
        cancelled(signal);
        const position = next, count = Math.min(CHUNK, length - position);
        next += count;
        const reads = await Promise.allSettled([localRead(local, left, position, count), remoteRead(sftp, remote, right, position, count, undefined, signal)]);
        for (const read of reads) if (read.status === 'rejected') throw read.reason;
        const [a, b] = reads as PromiseFulfilledResult<number>[];
        if (a.value !== count || b.value !== count || !left.subarray(0, count).equals(right.subarray(0, count))) throw mismatch();
        cancelled(signal);
        done += count; update(done);
      }
    } catch (error) { failed = true; throw error; }
  }));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  cancelled(signal);
}

class VerificationMismatch extends Error {}
function mismatch(): Error {
  return new VerificationMismatch('已有内容或校验内容不一致，保留 .gooeshell.part；请改用新目标或检查源文件');
}

async function localHash(local: FileHandle, length: number, signal: AbortSignal, update: (done: number) => void): Promise<string> {
  const buffer = Buffer.allocUnsafe(HASH_CHUNK), hash = createHash('sha256');
  for (let position = 0; position < length;) {
    signal.throwIfAborted();
    const count = Math.min(HASH_CHUNK, length - position);
    if (await localRead(local, buffer, position, count) !== count) throw mismatch();
    hash.update(buffer.subarray(0, count));
    position += count; update(position);
  }
  signal.throwIfAborted();
  return hash.digest('hex');
}

async function verify(
  local: FileHandle, sftp: SFTPWrapper, remote: Buffer, remotePath: string, length: number,
  signal: AbortSignal, info: TransferInfo, emit: (force?: boolean) => void,
  stage: 'resume' | 'final', remoteHash?: RemoteTransferHash,
): Promise<{localAfter:LocalStats;remoteAfter:Stats}|undefined> {
  cancelled(signal);
  if (!length) return;
  const start = (method: 'sha256' | 'readback') => {
    info.verification = { done: 0, total: length, stage, method }; emit(true); cancelled(signal);
  };
  const update = (done: number) => {
    info.verification = { ...info.verification!, done }; emit();
  };
  const [localBefore, remoteBefore] = await Promise.all([local.stat(), sftpCall<Stats>(cb => sftp.fstat(remote, cb))]);
  let verified = false;
  if (remoteHash && length >= 256 * 1024) {
    start('sha256');
    const stop = new AbortController(), combined = AbortSignal.any([signal, stop.signal]);
    const useReadback = new Error('使用兼容校验');
    let localDone = 0, remoteDone = 0;
    let firstFailure: unknown, failed = false;
    const drainOnFailure = async <T>(operation: Promise<T>): Promise<T> => {
      try { return await operation; } catch (error) {
        if (error !== useReadback && !failed) { firstFailure = error; failed = true; }
        stop.abort(); throw error;
      }
    };
    const results = await Promise.allSettled([
      drainOnFailure(localHash(local, length, combined, done => { localDone = done; update(Math.min(localDone, remoteDone)); })),
      drainOnFailure(remoteHash(remotePath, length, combined, done => { remoteDone = done; update(Math.min(localDone, remoteDone)); }).then(result => {
        if (!result) stop.abort(useReadback);
        return result;
      })),
    ]);
    cancelled(signal);
    // Preserve the actual failure rather than the other reader's secondary
    // cancellation. A capability fallback is the only intentionally aborted hash.
    if (failed) throw firstFailure;
    const [left, right] = results;
    if (right.status === 'rejected') throw right.reason;
    if (left.status === 'rejected' && left.reason !== useReadback) throw left.reason;
    if (right.value) {
      if (left.status !== 'fulfilled') throw mismatch();
      if (right.value.size !== remoteBefore.size || right.value.mtime !== remoteBefore.mtime) throw new Error('远程文件在校验期间改变，保留 .part');
      if (right.value.sha256 !== left.value) throw mismatch();
      verified = true;
    }
  }
  if (!verified) { start('readback'); await compare(local, sftp, remote, length, signal, update); }
  cancelled(signal);
  const [localAfter, remoteAfter] = await Promise.all([local.stat(), sftpCall<Stats>(cb => sftp.fstat(remote, cb))]);
  if (localBefore.size !== localAfter.size || localBefore.mtimeMs !== localAfter.mtimeMs || localBefore.ctimeMs !== localAfter.ctimeMs
    || localBefore.ino !== localAfter.ino || localBefore.dev !== localAfter.dev
    || remoteBefore.size !== remoteAfter.size || remoteBefore.mtime !== remoteAfter.mtime) {
    throw new Error('文件在校验期间改变，保留 .part');
  }
  update(length); cancelled(signal);
  return {localAfter,remoteAfter};
}

interface Item { source: string; destination: string; directory: boolean; size: number; }

async function verifyPublished(
  sftp: SFTPWrapper, item: Item, uploading: boolean, signal: AbortSignal, info: TransferInfo,
  emit: (force?: boolean) => void, remoteHash?: RemoteTransferHash,
): Promise<void> {
  const localPath = uploading ? item.source : item.destination;
  const remotePath = uploading ? item.destination : item.source;
  const local = await fs.open(localPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  let remote: Buffer | undefined;
  try {
    remote = await sftpCall<Buffer>(cb => sftp.open(remotePath, 'r', cb));
    const verified = await verify(local, sftp, remote, remotePath, item.size, signal, info, emit, 'resume', remoteHash);
    const left = verified?.localAfter ?? await local.stat();
    const right = verified?.remoteAfter ?? await sftpCall<Stats>(cb => sftp.fstat(remote!, cb));
    const [localNow, remoteNow] = await Promise.all([fs.lstat(localPath), remoteStat(sftp, remotePath)]);
    if (!left.isFile() || !right.isFile() || left.size !== item.size || right.size !== item.size
      || !localNow.isFile() || localNow.ino !== left.ino || localNow.dev !== left.dev || localNow.ctimeMs !== left.ctimeMs
      || !remoteNow?.isFile() || remoteNow.size !== item.size || remoteNow.mtime !== right.mtime) throw mismatch();
  } catch (error) {
    if (error instanceof VerificationMismatch) throw new Error(`已有文件内容不一致，不会覆盖：${item.destination}`);
    throw error;
  } finally {
    if (remote) await remoteClose(sftp, remote).catch(() => undefined);
    await local.close();
  }
}

async function plan(sftp: SFTPWrapper, request: TransferRequest, signal: AbortSignal): Promise<Item[]> {
  const items: Item[] = [];
  const add = (item: Item) => {
    if (items.length >= MAX_ENTRIES) throw new Error(`单次目录任务最多支持 ${MAX_ENTRIES} 个条目，请分批传输`);
    items.push(item);
  };
  if (request.direction === 'upload') {
    const target = await sftpCall<string>(cb => sftp.realpath(request.destinationDir, cb));
    const stat = await remoteStat(sftp, target);
    if (!stat?.isDirectory()) throw new Error('上传目标必须是远程目录');
    const visit = async (source: string, destination: string, depth: number): Promise<void> => {
      cancelled(signal);
      if (depth > 64) throw new Error('目录层级超过 64 层，请分批传输');
      const stat = await fs.lstat(source);
      if (stat.isSymbolicLink()) throw new Error(`目录包含符号链接，首版不会自动跟随：${source}`);
      if (stat.isDirectory()) {
        add({ source, destination, directory: true, size: 0 });
        const children = await fs.readdir(source);
        for (const name of children) await visit(path.join(source, name), path.posix.join(destination, entryName(name)), depth + 1);
      } else if (stat.isFile()) add({ source, destination, directory: false, size: validateSize(stat.size) });
      else throw new Error(`只支持普通文件和目录：${source}`);
    };
    const source = path.resolve(request.source);
    await visit(source, path.posix.join(target, entryName(path.basename(source))), 0);
  } else {
    const destination = await fs.realpath(request.destinationDir);
    if (!(await fs.stat(destination)).isDirectory()) throw new Error('下载目标必须是本地目录');
    const source = await sftpCall<string>(cb => sftp.realpath(request.source, cb));
    const visit = async (remote: string, local: string, depth: number): Promise<void> => {
      cancelled(signal);
      if (depth > 64) throw new Error('目录层级超过 64 层，请分批传输');
      const stat = await remoteStat(sftp, remote);
      if (!stat) throw new Error(`远程文件不存在：${remote}`);
      if (stat.isSymbolicLink()) throw new Error(`目录包含符号链接，首版不会自动跟随：${remote}`);
      if (stat.isDirectory()) {
        add({ source: remote, destination: local, directory: true, size: 0 });
        const children = await sftpCall<import('ssh2').FileEntry[]>(cb => sftp.readdir(remote, cb));
        for (const child of children) {
          if (child.filename === '.' || child.filename === '..') continue;
          const name = entryName(child.filename, true);
          await visit(path.posix.join(remote, name), path.join(local, name), depth + 1);
        }
      } else if (stat.isFile()) add({ source: remote, destination: local, directory: false, size: validateSize(stat.size) });
      else throw new Error(`只支持普通文件和目录：${remote}`);
    };
    // Refuse a selected symbolic link instead of silently following realpath.
    if ((await remoteStat(sftp, request.source))?.isSymbolicLink()) throw new Error('请选择链接指向的实际文件或目录');
    await visit(source, path.join(destination, entryName(path.posix.basename(source), true)), 0);
  }
  return items;
}

async function checkSpace(sftp: SFTPWrapper, request: TransferRequest, items: Item[], total: number, signal: AbortSignal): Promise<void> {
  if (!total) return;
  const uploading = request.direction === 'upload';
  let available: number;
  if (uploading) {
    if (!sftp.ext_openssh_statvfs) return;
    try {
      const stat = await sftpCall<{ f_frsize: number | bigint; f_bavail: number | bigint }>(cb =>
        sftp.ext_openssh_statvfs(path.posix.dirname(items[0].destination), cb));
      available = Number(stat.f_frsize) * Number(stat.f_bavail);
    } catch (error) {
      if ((error as {code?: number}).code === 8 || (error as Error).message === 'Server does not support this extended request') return;
      throw error;
    }
  } else {
    const stat = await fs.statfs(path.dirname(items[0].destination));
    available = stat.bsize * stat.bavail;
  }
  if (!Number.isFinite(available) || available < 0 || total <= available) return;
  // Probe existing files only when the entire payload would not fit. All reused bytes
  // still go through normal verification before being accepted.
  let needed = total;
  if (request.resume) {
    const stat = (name: string) => uploading ? remoteStat(sftp, name) : localStat(name);
    for (const item of items) {
      cancelled(signal);
      if (item.directory || !item.size) continue;
      const published = items[0].directory && await stat(item.destination);
      if (published && published.isFile() && published.size === item.size) needed -= item.size;
      else {
        const partial = await stat(`${item.destination}.gooeshell.part`);
        if (partial?.isFile() && partial.size <= item.size) needed -= partial.size;
      }
    }
  }
  if (needed > available) throw new Error(`${uploading ? '远程' : '本地'}目标空间不足，需 ${needed} 字节，可用 ${available} 字节`);
}

export async function performSftpTransfer(
  sftp: SFTPWrapper, request: TransferRequest, info: TransferInfo,
  signal: AbortSignal, emit: (force?: boolean) => void, endpointKey: string,
  remoteHash?: RemoteTransferHash, pausePoint?: PausePoint, limited?: () => boolean,
): Promise<void> {
  trackSftp(sftp);
  const progress = new TransferProgress(info, emit, signal);
  const uploading = request.direction === 'upload';
  const reserved = new Set<string>();
  const reserve = (target: string) => {
    const key = uploading ? `remote:${endpointKey}:${target}` : `local:${process.platform === 'win32' ? target.toUpperCase() : target}`;
    if (reserved.has(key)) throw new Error(`目录内目标路径冲突：${target}`);
    if (activeTargets.has(key)) throw new Error('另一个任务正在写入同一目标，请等待该任务结束');
    reserved.add(key); activeTargets.add(key);
  };
  try {
    progress.phase('checking');
    const items = await plan(sftp, request, signal);
    if (info.retryAttempt && info.filesTotal !== undefined && info.destination !== items[0].destination) throw new Error('重试时目标路径已改变，已停止传输');
    info.done = 0;
    info.filesDone = 0;
    info.filesTotal = items.reduce((count, item) => count + Number(!item.directory), 0);
    info.total = validateSize(items.reduce((sum, item) => sum + item.size, 0));
    if (items[0]) info.destination = items[0].destination;
    // Reserve both names before writing anything. Downloads share one local namespace across servers.
    for (const item of items) {
      reserve(item.destination);
      if (!item.directory) reserve(`${item.destination}.gooeshell.part`);
    }
    emit(true);
    await checkSpace(sftp, request, items, info.total, signal);
    for (const item of items) {
      cancelled(signal);
      const paused = pausePoint?.();
      if (paused) { await paused; cancelled(signal); }
      if (item.directory) {
        if (request.direction === 'upload') {
          const existing = await remoteStat(sftp, item.destination);
          if (existing && !existing.isDirectory()) throw new Error(`目标不是目录：${item.destination}`);
          if (!existing) await new Promise<void>((resolve, reject) => sftp.mkdir(item.destination, { mode: 0o755 }, error => error ? reject(error) : resolve()));
        } else {
          const existing = await localStat(item.destination);
          if (existing) {
            if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error(`本地目标不是普通目录：${item.destination}`);
          } else await fs.mkdir(item.destination);
        }
        continue;
      }
      const existing = uploading ? await remoteStat(sftp, item.destination) : await localStat(item.destination);
      if (existing) {
        if (!request.resume || !items[0].directory || !existing.isFile() || existing.isSymbolicLink()) {
          throw new Error(`目标文件已存在，不会覆盖：${item.destination}`);
        }
        if (existing.size !== item.size) throw new Error(`已有文件大小不一致，不会覆盖：${item.destination}`);
        progress.phase('checking');
        await verifyPublished(sftp, item, uploading, signal, info, emit, remoteHash);
        cancelled(signal);
        info.done += item.size; emit();
      } else if (uploading) await upload(sftp, item, request.resume, info, signal, emit, progress, remoteHash, pausePoint);
      else await download(sftp, item, request.resume, info, signal, emit, progress, remoteHash, pausePoint, limited);
      info.filesDone++; emit();
    }
  } finally {
    for (const key of reserved) activeTargets.delete(key);
    progress.dispose();
  }
}

async function upload(sftp: SFTPWrapper, item: Item, resume: boolean, info: TransferInfo, signal: AbortSignal, emit: (force?: boolean) => void, progress: TransferProgress, remoteHash?: RemoteTransferHash, pausePoint?: PausePoint): Promise<void> {
  const partial = `${item.destination}.gooeshell.part`;
  const existing = await remoteStat(sftp, partial);
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('远程 .part 不是普通文件');
  if (existing && !resume) throw new Error('已有 .gooeshell.part；请选择“校验后续传”，或改用新目标');
  const offset = existing ? validateSize(existing.size) : 0;
  if (offset > item.size) throw new Error('远程 .part 比本地源文件大，请改用新目标');
  const local = await fs.open(item.source, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  let remote: Buffer | undefined;
  try {
    const before = await local.stat();
    if (!before.isFile() || before.size !== item.size) throw new Error('本地源文件在准备任务后发生变化');
    // SSH_FXF_READ | WRITE | CREAT | EXCL. No TRUNC, including when resuming.
    remote = await sftpCall<Buffer>(cb => sftp.open(partial, existing ? 'r+' : 0x2b, { mode: 0o600 }, cb));
    progress.phase('checking');
    await verify(local, sftp, remote, partial, offset, signal, info, emit, 'resume', remoteHash);
    const completedBefore = info.done;
    info.done += offset;
    progress.phase('transferring');
    const buffer = Buffer.allocUnsafe(CHUNK);
    for (let position = offset; position < before.size;) {
      const count = Math.min(CHUNK, before.size - position);
      const paused = pausePoint?.(count);
      if (paused) await paused;
      cancelled(signal);
      if (await localRead(local, buffer, position, count) !== count) throw new Error('本地源文件提前结束，保留 .part');
      await new Promise<void>((resolve, reject) => sftp.write(remote!, buffer, 0, count, position, error => error ? reject(error) : resolve()));
      progress.transferred(count);
      position += count; info.done = completedBefore + position; emit();
    }
    progress.phase('checking');
    // A renamed file stays accessible through its old handle. Verify the pathname we will publish.
    await remoteClose(sftp, remote); remote = undefined;
    cancelled(signal);
    const candidate = await remoteStat(sftp, partial);
    if (!candidate?.isFile() || candidate.isSymbolicLink() || candidate.size !== before.size) throw new Error('远程 .part 已改变，未发布目标文件');
    remote = await sftpCall<Buffer>(cb => sftp.open(partial, 'r', cb));
    const verified = await verify(local, sftp, remote, partial, before.size, signal, info, emit, 'final', remoteHash);
    const after = verified?.localAfter ?? await local.stat();
    const remoteAfter = verified?.remoteAfter ?? await sftpCall<Stats>(cb => sftp.fstat(remote!, cb));
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || remoteAfter.size !== before.size) throw new Error('文件在传输/校验期间改变，保留 .part');
    await remoteClose(sftp, remote); remote = undefined;
    cancelled(signal);
    const [target, current] = await Promise.all([remoteStat(sftp, item.destination), remoteStat(sftp, partial)]);
    if (target) throw new Error('目标文件已被另一个任务创建，保留 .part');
    if (!current?.isFile() || current.isSymbolicLink() || current.size !== remoteAfter.size || current.mtime !== remoteAfter.mtime) {
      throw new Error('远程 .part 在校验后改变，未发布目标文件');
    }
    cancelled(signal);
    // Standard SFTP v3 rename does not overwrite. Do not use posix-rename extension.
    await new Promise<void>((resolve, reject) => sftp.rename(partial, item.destination, error =>
      error ? reject(new Error(`远程提交未确认，请检查目标文件：${error.message}`)) : resolve()));
  } finally {
    if (remote) await remoteClose(sftp, remote).catch(() => undefined);
    await local.close();
  }
}

async function download(sftp: SFTPWrapper, item: Item, resume: boolean, info: TransferInfo, signal: AbortSignal, emit: (force?: boolean) => void, progress: TransferProgress, remoteHash?: RemoteTransferHash, pausePoint?: PausePoint, limited?: () => boolean): Promise<void> {
  const partial = `${item.destination}.gooeshell.part`;
  const existing = await localStat(partial);
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('本地 .part 不是普通文件');
  if (existing && !resume) throw new Error('已有 .gooeshell.part；请选择“校验后续传”，或改用新目标');
  if (existing) checkPartialLinks(existing);
  const offset = existing ? validateSize(existing.size) : 0;
  if (offset > item.size) throw new Error('本地 .part 比远程源文件大，请改用新目标');
  const local = await fs.open(partial, existing ? 'r+' : 'wx+');
  let remote: Buffer | undefined;
  try {
    const opened = await local.stat();
    checkPartialLinks(opened);
    if (existing && (existing.ino !== opened.ino || existing.dev !== opened.dev || existing.size !== opened.size)) throw new Error('.part 在打开时发生变化');
    remote = await sftpCall<Buffer>(cb => sftp.open(item.source, 'r', cb));
    const before = await sftpCall<Stats>(cb => sftp.fstat(remote!, cb));
    if (!before.isFile() || before.size !== item.size) throw new Error('远程源文件在准备任务后发生变化');
    progress.phase('checking');
    const prefix = await verify(local, sftp, remote, item.source, offset, signal, info, emit, 'resume', remoteHash);
    if (prefix) checkPartialLinks(prefix.localAfter);
    const completedBefore = info.done;
    info.done += offset; progress.phase('transferring');
    await downloadContents(local, sftp, remote, offset, before.size, signal,
      bytes => progress.transferred(bytes), position => { info.done = completedBefore + position; emit(); }, pausePoint, limited);
    progress.phase('checking');
    await local.sync();
    const verified = await verify(local, sftp, remote, item.source, before.size, signal, info, emit, 'final', remoteHash);
    const after = verified?.remoteAfter ?? await sftpCall<Stats>(cb => sftp.fstat(remote!, cb));
    const currentPath = await fs.lstat(partial);
    checkPartialLinks(currentPath);
    if (before.size !== after.size || before.mtime !== after.mtime || currentPath.ino !== opened.ino || currentPath.dev !== opened.dev || currentPath.size !== before.size) throw new Error('文件在传输/校验期间改变，保留 .part');
    cancelled(signal);
    // Atomic no-replace publication on NTFS/ext4. Retain .part on unsupported FS.
    await fs.link(partial, item.destination).catch(error => { throw new Error(`无法发布下载文件（完整 .part 已保留）：${(error as Error).message}`); });
    await fs.unlink(partial).catch(() => undefined);
  } finally {
    if (remote) await remoteClose(sftp, remote).catch(() => undefined);
    await local.close();
  }
}
