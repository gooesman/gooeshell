import { promises as fs } from 'node:fs';
import { setTimeout as waitToReconnect } from 'node:timers/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper, type Stats } from 'ssh2';
import iconv from 'iconv-lite';
import type {
  AppEvent, CommandResult, ConnectRequest, FileListing, HostKeyDecision, HostProfile, JumpHostProfile,
  EditableTextFile, EditorEncoding, RemoteRequest, SshSessionInfo, TextFile, TextWriteResult, TransferInfo, TransferRequest, ServerTransferRequest,
} from '../shared/types';
import { runRemoteOperation } from './remote-helper';
import { isSftpClosed, performSftpTransfer, remoteClose, remoteStat, sftpCall, trackSftp } from './sftp-transfer';
import { decodeEditableText, encodeEditableText, serializeTextWrite, textConflict, textRevision, validateExpectedRevision } from './text-files';
import {cleanCommandText} from './command-store';
import {readTerminalDirectory, type TerminalDirectory} from './terminal-cwd';
import { remoteMutationPath } from './file-mutations';
import { performArchiveTransfer } from './archive-transfer';
import { canonicalPublicKey, type ResolvedLocalKey } from './local-keys';
import { installPublicKey } from './ssh-key-install';
import { createTransferHash } from './transfer-hash-probe';
import { SHELL_INTEGRATION_COMMAND } from './shell-integration';
import {executeBridgeCommand} from './bridge-command';
import {startBridgeTask,listBridgeTasks,readBridgeTask,stopBridgeTask} from './bridge-task';
import {readBridgeLog} from './bridge-log';
import {performServerTransfer} from './server-transfer';
import type {BridgeCommand,BridgeTaskStart,BridgeTaskRead,BridgeLogRead} from '../shared/mcp';

const HIGH_WATER = 512 * 1024;
const LOW_WATER = 128 * 1024;
const MAX_TEXT = 2 * 1024 * 1024;
type TrustedHost = { fingerprint: string; savedAt: string };
type TrustStore = { version: 1; hosts: Record<string, TrustedHost> };
type Credentials = Pick<ConnectConfig, 'password' | 'privateKey' | 'passphrase' | 'agent' | 'authHandler'>;
interface Session {
  id: string;
  profile: HostProfile;
  skipHostKeyVerification: boolean;
  bridgeHostKeyDecision?: 'once' | 'save';
  credentials: Credentials;
  jumpCredentials: Credentials;
  skipJumpHostKeyVerification: boolean;
  abort: AbortController;
  jump?: JumpTransport;
  jumpReady?: Promise<JumpTransport>;
  fingerprint?: string;
  clients: Set<Client>;
  forwards: Set<ClientChannel>;
  shell?: ClientChannel;
  terminalClient?: Client;
  directoryProbe?: Promise<TerminalDirectory>;
  control?: Promise<{ client: Client; sftp: SFTPWrapper }>;
  pendingBytes: number;
  terminalReady: boolean;
  terminalCols: number;
  terminalRows: number;
  closed: boolean;
  ephemeral?: boolean;
}
interface JumpTransport {
  id: string;
  poolKey?: string;
  profile: JumpHostProfile;
  credentials: Credentials;
  skipHostKeyVerification: boolean;
  bridgeHostKeyDecision?: 'once' | 'save';
  storedFingerprint?: string;
  fingerprint?: string;
  client: Client;
  ready: Promise<void>;
  sessions: Set<Session>;
  abort: AbortController;
  closed: boolean;
  established: boolean;
  failure?: Error;
}
interface TransferJob {
  info: TransferInfo; abort: AbortController; client?: Client; completion?:Promise<unknown>;
  start?: () => void;
  resume?: () => void;
}
const transferFinished = (info: TransferInfo) => ['completed', 'cancelled', 'failed'].includes(info.state);
function transferDisconnected(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  if (code !== undefined) return [6, 7, 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE'].includes(code as string | number);
  return error instanceof Error && [
    'No response from server', 'SFTP 连接已关闭', 'SFTP 连接已关闭，校验已停止',
    'SSH 连接已断开，校验已停止', '文件连接已断开，未完成的 .gooeshell.part 文件已保留',
  ].includes(error.message);
}
interface HostQuestion { resolve: (decision: HostKeyDecision) => void; timer: NodeJS.Timeout; ownerId: string }
interface ConnectAttempt { cancelled:boolean;session?:Session; }

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function endpoint(profile: Pick<HostProfile, 'host' | 'port'>): string { return `[${profile.host.toLowerCase()}]:${profile.port}`; }
function targetEndpoint(session: Session): string {
  const jump = session.jump;
  // A private target address behind one bastion must not inherit another route's trust.
  return jump ? `via:${JSON.stringify([endpoint(jump.profile), jump.profile.username, jump.fingerprint])}:${endpoint(session.profile)}` : endpoint(session.profile);
}
function eraseCredentials(credentials: Credentials): void {
  if (Buffer.isBuffer(credentials.privateKey)) credentials.privateKey.fill(0);
  for (const key of Object.keys(credentials) as (keyof Credentials)[]) delete credentials[key];
}
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancelled = () => { cleanup(); reject(new Error('连接已取消或关闭')); };
    const cleanup = () => signal.removeEventListener('abort', cancelled);
    promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) cancelled(); else signal.addEventListener('abort', cancelled, { once: true });
  });
}
function validPath(value: string): string {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('路径不能为空，也不能包含 NUL 字符');
  return value;
}
function modeValue(mode: number): number {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new Error('权限必须在 000 至 777 之间，不能添加特殊权限位');
  return mode;
}
function sameFile(a: Stats, b: Stats): boolean { return a.size === b.size && a.mtime === b.mtime && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid; }
function textMetadata(info: Stats): number[] { return [info.size, info.mtime, info.mode, info.uid, info.gid]; }
function remoteError(error: unknown): Error {
  if ((error as { code?: number }).code === 3) return new Error('PERMISSION_DENIED：权限不足。可选择“使用 sudo 重试”，并为本次操作输入 sudo 密码。');
  return error instanceof Error ? error : new Error(String(error));
}

/** Lives in a worker: rendering, SSH crypto and file I/O never share the UI thread. */
export class SshService {
  private readonly sessions = new Map<string, Session>();
  private readonly bridgeJobs = new Map<string,AbortController>();
  private readonly jobs = new Map<string, TransferJob>();
  private transfersPaused = false;
  private transferRate = 0;
  private readonly questions = new Map<string, HostQuestion>();
  private readonly attempts = new Map<string, ConnectAttempt>();
  private readonly keyAttempts = new Map<string, { cancelled: boolean; session?: Session }>();
  private readonly jumps = new Set<JumpTransport>();
  private readonly jumpPool = new Map<string, Set<JumpTransport>>();
  private trust?: Promise<TrustStore>;
  private saveQueue: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly emit: (event: AppEvent) => void, private readonly knownHostsFile: string) {}

  private trustStore(): Promise<TrustStore> {
    return this.trust ??= (async () => {
      let contents: string;
      try { contents = await fs.readFile(this.knownHostsFile, 'utf8'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, hosts: {} };
        throw error;
      }
      let parsed: TrustStore;
      try { parsed = JSON.parse(contents); } catch { throw new Error('已保存的服务器指纹文件损坏，连接已停止。请检查该文件后重试。'); }
      if (parsed.version !== 1 || !parsed.hosts || typeof parsed.hosts !== 'object' || Array.isArray(parsed.hosts)) throw new Error('服务器指纹文件格式不受支持');
      for (const record of Object.values(parsed.hosts)) {
        if (!record || typeof record.fingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(record.fingerprint)) throw new Error('服务器指纹文件包含无效记录');
      }
      return parsed;
    })();
  }

  private async saveFingerprint(key: string, fingerprint: string): Promise<void> {
    const write = async () => {
      const store = await this.trustStore();
      const updated: TrustStore = { version: 1, hosts: { ...store.hosts, [key]: { fingerprint, savedAt: new Date().toISOString() } } };
      await fs.mkdir(path.dirname(this.knownHostsFile), { recursive: true });
      const temporary = `${this.knownHostsFile}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify(updated, null, 2), { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, this.knownHostsFile);
        store.hosts = updated.hosts;
      } finally { await fs.unlink(temporary).catch(() => {}); }
    };
    const result = this.saveQueue.then(write);
    this.saveQueue = result.catch(() => {});
    await result;
  }

  private async verifyHost(
    owner: Session | JumpTransport, profile: Pick<HostProfile, 'host' | 'port' | 'rememberHost'>,
    skip: boolean, trustKey: string, key: Buffer, role?: 'jump' | 'target', via?: string,
  ): Promise<boolean> {
    if (owner.closed || this.stopped) return false;
    const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
    if (owner.fingerprint) {
      if (owner.fingerprint === fingerprint) return true;
      throw new Error('此会话的后续连接返回了不同的服务器指纹，连接已拒绝，请重新连接并核实服务器身份。');
    }
    if (skip) { owner.fingerprint = fingerprint; return true; }
    if (owner.bridgeHostKeyDecision) {
      if (owner.bridgeHostKeyDecision === 'save') await this.saveFingerprint(trustKey, fingerprint);
      if (owner.closed || this.stopped) return false;
      owner.fingerprint = fingerprint;
      return true;
    }
    const previousFingerprint = profile.rememberHost
      ? (await this.trustStore()).hosts[trustKey]?.fingerprint
      : undefined;
    if(owner.closed||this.stopped)return false;
    if (previousFingerprint === fingerprint) { owner.fingerprint = fingerprint; return true; }
    const requestId = randomUUID();
    const decision = await new Promise<HostKeyDecision>(resolve => {
      const timer = setTimeout(() => {
        this.questions.delete(requestId);
        resolve('reject');
      }, 120_000);
      timer.unref();
      this.questions.set(requestId, { resolve, timer, ownerId: owner.id });
      this.emit({ type: 'hostKey', requestId, host: profile.host, port: profile.port, fingerprint, previousFingerprint, saveAllowed: profile.rememberHost, role, via });
    });
    if (decision === 'reject' || owner.closed || this.stopped) return false;
    if (decision === 'save' && profile.rememberHost) await this.saveFingerprint(trustKey, fingerprint);
    if (owner.closed || this.stopped) return false;
    owner.fingerprint = fingerprint;
    return true;
  }

  private verify(session: Session, key: Buffer): Promise<boolean> {
    return this.verifyHost(session, session.profile, session.skipHostKeyVerification, targetEndpoint(session), key,
      session.jump ? 'target' : undefined, session.jump ? `${session.jump.profile.username}@${endpoint(session.jump.profile)}` : undefined);
  }

  confirmHostKey(requestId: string, decision: HostKeyDecision): void {
    if (!['once', 'save', 'reject'].includes(decision)) throw new Error('无效的指纹确认选项');
    const question = this.questions.get(requestId);
    if (!question) return;
    clearTimeout(question.timer);
    this.questions.delete(requestId);
    question.resolve(decision);
  }

  private authenticate(client: Client, config: ConnectConfig, signal: AbortSignal, verify: (key: Buffer) => Promise<boolean>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        client.removeListener('error', fail); client.removeListener('close', closed); client.removeListener('ready', ready);
        signal.removeEventListener('abort', cancelled);
      };
      const fail = (error: Error) => { if (!settled) { settled = true; cleanup(); reject(error); } };
      const closed = () => fail(new Error('SSH 连接在认证完成前关闭'));
      const cancelled = () => { fail(new Error('连接已取消或关闭')); client.destroy(); };
      const ready = () => { if (!settled) { settled = true; cleanup(); client.setNoDelay(true); resolve(); } };
      if (signal.aborted) { cancelled(); return; }
      client.once('error', fail); client.once('close', closed); client.once('ready', ready);
      signal.addEventListener('abort', cancelled, { once: true });
      try {
        client.connect({ ...config, readyTimeout: 150_000, keepaliveInterval: 20_000, keepaliveCountMax: 3,
          hostVerifier: (key: Buffer, accept: (accepted: boolean) => void) => {
            void verify(key).then(accepted => accept(!signal.aborted && accepted), error => {
              fail(new Error(`服务器指纹校验失败：${message(error)}`)); accept(false);
            });
          },
        });
      } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  private jumpPoolKey(session: Session): string {
    const profile = session.profile.jumpHost!;
    const credentials = session.jumpCredentials;
    // Passwords/private keys never become a map key, diagnostic or stored identifier.
    const hash = createHash('sha256');
    for (const value of [JSON.stringify([endpoint(profile), profile.username, profile.auth, profile.rememberHost,
      session.skipJumpHostKeyVerification, session.bridgeHostKeyDecision]), credentials.password ?? '', credentials.privateKey ?? '',
      credentials.passphrase ?? '', typeof credentials.agent === 'string' ? credentials.agent : '']) {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
      hash.update(String(bytes.length)).update(':').update(bytes);
    }
    return hash.digest('hex');
  }

  private createJump(session: Session, poolKey: string | undefined, storedFingerprint: string | undefined): JumpTransport {
    const credentials = { ...session.jumpCredentials };
    if (Buffer.isBuffer(credentials.privateKey)) credentials.privateKey = Buffer.from(credentials.privateKey);
    const jump: JumpTransport = {
      id: randomUUID(), poolKey, profile: { ...session.profile.jumpHost! }, credentials,
      skipHostKeyVerification: session.skipJumpHostKeyVerification, bridgeHostKeyDecision: session.bridgeHostKeyDecision, storedFingerprint,
      client: new Client(), ready: Promise.resolve(), sessions: new Set(), abort: new AbortController(), closed: false, established: false,
    };
    this.jumps.add(jump);
    if (poolKey) {
      const candidates = this.jumpPool.get(poolKey) ?? new Set<JumpTransport>();
      candidates.add(jump); this.jumpPool.set(poolKey, candidates);
    }
    // Keep error listeners for the entire transport lifetime, including rekey/keepalive failures.
    jump.client.on('error', error => { if (jump.established) this.closeJump(jump, `跳板机连接出错：${message(error)}`); });
    jump.client.on('close', () => { if (jump.established) this.closeJump(jump, '跳板机连接已断开，请重新连接'); });
    // Defer network setup until the first lease has been attached; a cancelled
    // first consumer may disappear while another is still awaiting the same transport.
    jump.ready = Promise.resolve().then(async () => {
      if (jump.closed || !jump.sessions.size) throw new Error('跳板机连接已取消');
      try {
        await this.authenticate(jump.client, { host: jump.profile.host, port: jump.profile.port,
          username: jump.profile.username, ...jump.credentials }, jump.abort.signal,
        key => this.verifyHost(jump, jump.profile, jump.skipHostKeyVerification, endpoint(jump.profile), key, 'jump'));
        if (jump.closed) throw new Error('跳板机连接已关闭');
        jump.established = true;
      } catch (error) {
        jump.failure = new Error(/authentication|authenticate|auth methods|private.?key|passphrase|认证/i.test(message(error))
          ? `JUMP_AUTH_FAILED: 跳板机认证失败：${message(error)}` : `跳板机连接失败：${message(error)}`);
        this.closeJump(jump, jump.failure.message);
        throw jump.failure;
      } finally { eraseCredentials(jump.credentials); }
    });
    void jump.ready.catch(() => {});
    return jump;
  }

  private acquireJump(session: Session): Promise<JumpTransport> {
    return session.jumpReady ??= (async () => {
      const profile = session.profile.jumpHost!;
      const storedFingerprint = profile.rememberHost && !session.skipJumpHostKeyVerification && session.bridgeHostKeyDecision !== 'once'
        ? (await this.trustStore()).hosts[endpoint(profile)]?.fingerprint : undefined;
      if (session.closed || this.stopped) throw new Error('连接已关闭');
      const poolKey = profile.reuseConnection ? this.jumpPoolKey(session) : undefined;
      // A later explicit saved-trust change must not inherit a stale pool decision.
      let jump = poolKey ? [...(this.jumpPool.get(poolKey) ?? [])].find(candidate => !candidate.closed &&
        (candidate.storedFingerprint === storedFingerprint || (storedFingerprint !== undefined && candidate.fingerprint === storedFingerprint))) : undefined;
      jump ??= this.createJump(session, poolKey, storedFingerprint);
      jump.sessions.add(session); session.jump = jump;
      try {
        await abortable(jump.ready, session.abort.signal);
        if (session.closed || jump.closed) throw new Error('跳板机连接已关闭');
        return jump;
      } catch (error) { this.releaseJump(session); throw jump.failure ?? error; }
      finally { eraseCredentials(session.jumpCredentials); }
    })();
  }

  private cancelQuestions(ownerId: string): void {
    for (const [id, question] of this.questions) {
      if (question.ownerId === ownerId) { this.confirmHostKey(id, 'reject'); this.emit({ type: 'hostKeyCancelled', requestId: id }); }
    }
  }

  private closeJump(jump: JumpTransport, reason: string): void {
    if (jump.closed) return;
    jump.closed = true;
    this.jumps.delete(jump);
    if (jump.poolKey) {
      const entries = this.jumpPool.get(jump.poolKey);
      entries?.delete(jump); if (!entries?.size) this.jumpPool.delete(jump.poolKey);
    }
    this.cancelQuestions(jump.id);
    jump.abort.abort(); jump.client.destroy(); eraseCredentials(jump.credentials);
    for (const session of [...jump.sessions]) this.finishSession(session, reason);
    jump.sessions.clear();
  }

  private releaseJump(session: Session): void {
    const jump = session.jump;
    if (!jump) return;
    session.jump = undefined;
    jump.sessions.delete(session);
    if (!jump.sessions.size) this.closeJump(jump, '跳板机连接已释放');
  }

  private forward(session: Session, jump: JumpTransport, signal: AbortSignal): Promise<ClientChannel> {
    return new Promise<ClientChannel>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer); signal.removeEventListener('abort', cancelled);
        jump.client.removeListener('close', closed); jump.client.removeListener('error', failed);
      };
      const failed = (error: Error) => { if (!settled) { settled = true; cleanup(); reject(error); } };
      const cancelled = () => failed(new Error('连接已取消或关闭'));
      const closed = () => failed(new Error('跳板机连接在转发建立前关闭'));
      const timer = setTimeout(() => failed(new Error('跳板机转发超时，请检查目标地址、端口和跳板机转发权限')), 30_000);
      timer.unref();
      if (signal.aborted || jump.closed) { cancelled(); return; }
      signal.addEventListener('abort', cancelled, { once: true });
      jump.client.once('close', closed); jump.client.once('error', failed);
      try {
        jump.client.forwardOut('127.0.0.1', 0, session.profile.host, session.profile.port, (error, stream) => {
          if (settled) { stream?.destroy(); return; }
          if (error) { failed(new Error(`跳板机无法转发到 ${endpoint(session.profile)}：${message(error)}`)); return; }
          settled = true; cleanup();
          stream.on('error', () => {});
          session.forwards.add(stream); stream.once('close', () => session.forwards.delete(stream));
          resolve(stream);
        });
      } catch (error) { failed(new Error(`跳板机转发失败：${message(error)}`)); }
    });
  }

  private monitorBridge(session: Session, client: Client, recover: boolean) {
    const lost = async (error?: Error) => {
      if (session.closed || session.terminalClient !== client) return;
      session.terminalClient = undefined;
      if (!recover || !session.fingerprint || session.profile.jumpHost || this.stopped) {
        this.finishSession(session, error ? `SSH 连接出错：${message(error)}` : 'SSH 连接已关闭');
        return;
      }
      client.destroy();
      try {
        await waitToReconnect(1000, undefined, { signal: session.abort.signal });
        // openClient checks the original fingerprint before accepting the transport.
        const next = await this.openClient(session);
        if (session.closed || this.stopped) { next.destroy(); return; }
        session.terminalClient = next;
        this.monitorBridge(session, next, false);
        this.emit({ type: 'notice', message: `已恢复 MCP 连接「${session.profile.name}」，中断的命令不会重发。` });
      } catch (failure) {
        this.finishSession(session, `MCP 连接恢复失败：${message(failure)}`);
      }
    };
    client.once('close', () => void lost());
    client.once('error', error => void lost(error));
  }

  private async openClient(session: Session, operationSignal?: AbortSignal): Promise<Client> {
    const signal = operationSignal ? AbortSignal.any([session.abort.signal, operationSignal]) : session.abort.signal;
    if (session.closed || this.stopped || signal.aborted) throw new Error('连接已关闭');
    let stream: ClientChannel | undefined;
    // A configured jump route is mandatory for every shell, SFTP control and transfer connection.
    if (session.profile.jumpHost) {
      const jump = operationSignal ? await abortable(this.acquireJump(session), signal) : await this.acquireJump(session);
      stream = await this.forward(session, jump, signal);
    }
    const client = new Client();
    session.clients.add(client);
    client.on('close', () => { session.clients.delete(client); stream?.destroy(); });
    client.on('error', () => {});
    try {
      await this.authenticate(client, {
        ...(stream ? { sock: stream } : { host: session.profile.host, port: session.profile.port }),
        username: session.profile.username, ...session.credentials,
      }, signal, key => this.verify(session, key));
      if (session.closed || signal.aborted) throw new Error('连接已关闭');
      return client;
    } catch (error) { client.destroy(); stream?.destroy(); throw error; }
  }

  async connect(request: ConnectRequest): Promise<SshSessionInfo> {
    const id=request.attemptId;
    if(id!==undefined&&(typeof id!=='string'||!id||id.length>255))throw new Error('连接请求编号无效');
    if(id&&this.attempts.has(id))throw new Error('此连接正在建立，请稍候');
    const attempt:ConnectAttempt={cancelled:false};
    if(id)this.attempts.set(id,attempt);
    try{return await this.connectAttempt(request,attempt);}
    catch(error){if(attempt.cancelled)throw new Error('CONNECTION_CANCELLED: 已取消连接');throw error;}
    finally{if(id&&this.attempts.get(id)===attempt)this.attempts.delete(id);}
  }

  cancelConnect(attemptId:string):void {
    const attempt=this.attempts.get(attemptId);if(!attempt)return;
    attempt.cancelled=true;
    if(attempt.session)this.finishSession(attempt.session,'已取消连接');
  }

  cancelSshKeyPush(attemptId: string): void {
    const attempt = this.keyAttempts.get(attemptId);
    if (!attempt) return;
    attempt.cancelled = true;
    if (attempt.session) this.finishSession(attempt.session, '已取消公钥推送');
  }

  /** Dedicated clients: no PTY, terminal events, history entry or existing-session mutation. */
  async pushSshKey(request: ConnectRequest & { key: ResolvedLocalKey; attemptId: string }): Promise<{
    installed: true; alreadyPresent: boolean; verified: boolean; verificationError?: string;
  }> {
    if (typeof request.attemptId !== 'string' || !request.attemptId || request.attemptId.length > 255) throw new Error('公钥推送请求编号无效');
    if (this.keyAttempts.has(request.attemptId)) throw new Error('此公钥正在推送，请稍候');
    const attempt: { cancelled: boolean; session?: Session } = { cancelled: false };
    this.keyAttempts.set(request.attemptId, attempt);
    const timer = setTimeout(() => this.cancelSshKeyPush(request.attemptId), 180_000); timer.unref();
    let selected: Credentials = {}, credentials: Credentials = {}, jumpCredentials: Credentials = {};
    try {
      if (this.stopped) throw new Error('应用正在退出');
      const key = canonicalPublicKey(request.key.publicKey);
      if (request.key.privateKeyPath) {
        selected = await this.readCredentials({ auth: 'key', privateKeyPath: request.key.privateKeyPath }, undefined, request.key.passphrase);
        const current = canonicalPublicKey(selected.privateKey as Buffer, request.key.passphrase);
        if (!current.isPrivate || current.publicKey !== key.publicKey) throw new Error('所选私钥已改变或与公钥不匹配，请重新选择');
        // Never fall back to a stored password, SSH Agent or server "none" authentication.
        selected.authHandler = ['publickey'];
      }
      const profile = { ...request.profile, ...(request.profile.jumpHost ? { jumpHost: { ...request.profile.jumpHost } } : {}) };
      if (!profile.host?.trim() || !profile.username?.trim() || !Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) throw new Error('请填写服务器地址、用户名和有效端口');
      credentials = await this.readCredentials(profile, request.password, request.passphrase);
      if (profile.jumpHost) jumpCredentials = await this.readCredentials(profile.jumpHost, request.jumpPassword, request.jumpPassphrase);
      if (attempt.cancelled || this.stopped) throw new Error('KEY_PUSH_CANCELLED: 已取消公钥推送');
      const session: Session = {
        id: randomUUID(), profile, credentials, jumpCredentials, ephemeral: true,
        skipHostKeyVerification: request.skipHostKeyVerification === true,
        skipJumpHostKeyVerification: request.skipJumpHostKeyVerification === true,
        abort: new AbortController(), clients: new Set(), forwards: new Set(), pendingBytes: 0,
        terminalReady: false, terminalCols: 100, terminalRows: 30, closed: false,
      };
      attempt.session = session;
      const client = await this.openClient(session);
      const result = await installPublicKey(client, key.publicKey, session.abort.signal);
      client.end();
      if (attempt.cancelled) throw new Error('KEY_PUSH_CANCELLED: 已取消公钥推送');
      if (!request.key.privateKeyPath) return { ...result, verified: false, verificationError: '仅选择了公钥文件，未进行私钥登录验证' };
      eraseCredentials(session.credentials); session.credentials = selected;
      try {
        const verification = await this.openClient(session);
        verification.end();
        if (attempt.cancelled) throw new Error('KEY_PUSH_CANCELLED: 已取消公钥推送');
        return { ...result, verified: true };
      } catch (error) {
        if (attempt.cancelled) throw error;
        return { ...result, verified: false, verificationError: `公钥已安装，但密钥登录验证失败：${message(error)}` };
      }
    } catch (error) {
      if (attempt.cancelled) throw new Error('KEY_PUSH_CANCELLED: 操作已取消或超时；公钥可能已安装，重试会自动去重');
      throw error;
    } finally {
      clearTimeout(timer);
      if (attempt.session) this.finishSession(attempt.session, '公钥推送结束');
      eraseCredentials(credentials); eraseCredentials(jumpCredentials); eraseCredentials(selected);
      this.keyAttempts.delete(request.attemptId);
    }
  }

  private async readCredentials(profile: Pick<HostProfile, 'auth' | 'privateKeyPath'>, password?: string, passphrase?: string): Promise<Credentials> {
    if (profile.auth === 'password') return { password: password ?? '' };
    if (profile.auth === 'key') {
      if (!profile.privateKeyPath) throw new Error('请选择私钥文件');
      return { privateKey: await fs.readFile(profile.privateKeyPath), passphrase };
    }
    if (profile.auth === 'agent') {
      const agent = process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
      if (!agent) throw new Error('SSH Agent 未配置，请选择密码或私钥认证');
      return { agent };
    }
    throw new Error('不支持的认证方式');
  }

  private async connectAttempt(request:ConnectRequest,attempt:ConnectAttempt):Promise<SshSessionInfo>{
    if (this.stopped) throw new Error('应用正在退出');
    const profile = { ...request.profile, ...(request.profile.jumpHost ? { jumpHost: { ...request.profile.jumpHost } } : {}) };
    if (!profile.host?.trim() || !profile.username?.trim() || !Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) throw new Error('请填写服务器地址、用户名和有效端口');
    if (!['utf8', 'gb18030', 'big5'].includes(profile.encoding)) throw new Error('不支持的终端编码');
    profile.host = profile.host.trim();
    if (profile.jumpHost) {
      const jump = profile.jumpHost;
      if (typeof jump.host !== 'string' || !jump.host.trim() || typeof jump.username !== 'string' || !jump.username.trim() ||
        !Number.isInteger(jump.port) || jump.port < 1 || jump.port > 65535) throw new Error('请填写跳板机地址、用户名和有效端口');
      if (typeof jump.rememberHost !== 'boolean' || typeof jump.reuseConnection !== 'boolean') throw new Error('跳板机信任与复用设置无效');
      jump.host = jump.host.trim(); jump.username = jump.username.trim();
    }
    const credentials = await this.readCredentials(profile, request.password, request.passphrase);
    let jumpCredentials: Credentials = {};
    try {
      if (profile.jumpHost) {
        try { jumpCredentials = await this.readCredentials(profile.jumpHost, request.jumpPassword, request.jumpPassphrase); }
        catch (error) { throw new Error(`JUMP_AUTH_FAILED: 无法读取跳板机认证信息：${message(error)}`); }
      }
      if (attempt.cancelled || this.stopped) throw new Error('CONNECTION_CANCELLED: 已取消连接');
    } catch (error) { eraseCredentials(credentials); eraseCredentials(jumpCredentials); throw error; }
    const session: Session = {
      id: randomUUID(), profile, skipHostKeyVerification: request.skipHostKeyVerification === true,
      bridgeHostKeyDecision: request.bridgeOnly ? request.bridgeHostKeyDecision : undefined,
      credentials, jumpCredentials, skipJumpHostKeyVerification: request.skipJumpHostKeyVerification === true,
      abort: new AbortController(), clients: new Set(), forwards: new Set(), pendingBytes: 0,
      terminalReady: false, terminalCols: 100, terminalRows: 30, closed: false,
    };
    attempt.session=session;
    this.sessions.set(session.id, session);
    try {
      const client = await this.openClient(session);
      session.terminalClient = client;
      if(request.bridgeOnly){
        this.monitorBridge(session, client, request.autoReconnect === true);
        return{id:session.id,profile:{...profile}};
      }
      const shell = await new Promise<ClientChannel>((resolve, reject) => {
        let settled=false;
        const cleanup=()=>{client.removeListener('close',closed);client.removeListener('error',failed);};
        const failed=(error:Error)=>{if(!settled){settled=true;cleanup();reject(error);}};
        const closed=()=>failed(new Error('SSH 连接在终端建立前关闭'));
        client.once('close',closed);client.once('error',failed);
        const window = {term:'xterm-256color',cols:100,rows:30};
        const opened = (error: Error | undefined, stream: ClientChannel) => {
          if(settled){stream?.destroy();return;}
          if(error){failed(error);return;}
          settled=true;cleanup();resolve(stream);
        };
        if (profile.shellIntegration === true) {
          // This is a new SSH exec + PTY request, never typed into a live shell
          // which could be waiting for a password or running an application.
          client.exec(SHELL_INTEGRATION_COMMAND, { pty: window }, (error, stream) => {
            if (error && !settled && !session.closed && !attempt.cancelled) {
              this.emit({ type: 'notice', message: '服务器不支持命令识别会话，已使用普通终端连接。' });
              client.shell(window, opened);
            } else opened(error, stream);
          });
        } else client.shell(window, opened);
      });
      if(session.closed||attempt.cancelled){shell.destroy();throw new Error('CONNECTION_CANCELLED: 已取消连接');}
      session.shell = shell;
      // The first resize is sent after the renderer subscribes, so its prompt is not lost.
      shell.pause();
      shell.stderr.pause();
      const output = (bytes: Buffer) => {
        if (!bytes.length || session.closed) return;
        session.pendingBytes += bytes.length;
        this.emit({ type: 'terminal', sessionId: session.id, data: bytes.toString('base64'), bytes: bytes.length });
        if (session.pendingBytes >= HIGH_WATER) { shell.pause(); shell.stderr.pause(); }
      };
      if (profile.encoding === 'utf8') {
        // xterm owns the streaming UTF-8 parser. Preserve escape sequences and
        // byte boundaries instead of decoding and re-encoding every SSH packet.
        shell.on('data', output);
        shell.stderr.on('data', output);
      } else {
        // Extended data and stdout are independent streams and must not share
        // an incremental legacy-encoding decoder.
        const stdoutDecoder = iconv.getDecoder(profile.encoding);
        const stderrDecoder = iconv.getDecoder(profile.encoding);
        shell.on('data', (bytes: Buffer) => output(Buffer.from(stdoutDecoder.write(bytes), 'utf8')));
        shell.stderr.on('data', (bytes: Buffer) => output(Buffer.from(stderrDecoder.write(bytes), 'utf8')));
        shell.on('end', () => output(Buffer.from(stdoutDecoder.end() ?? '', 'utf8')));
        shell.stderr.on('end', () => output(Buffer.from(stderrDecoder.end() ?? '', 'utf8')));
      }
      shell.on('error', (error: Error) => this.finishSession(session, `终端连接出错：${message(error)}`));
      shell.on('close', () => this.finishSession(session, '远程终端已关闭'));
      client.on('close', () => this.finishSession(session, 'SSH 连接已关闭'));
      client.on('error', error => this.finishSession(session, `SSH 连接出错：${message(error)}`));
      return { id: session.id, profile: { ...profile } };
    } catch (error) {
      this.finishSession(session, `连接失败：${message(error)}`);
      throw error;
    }
  }

  private session(id: string): Session {
    const result = this.sessions.get(id);
    if (!result || result.closed) throw new Error('此 SSH 会话已断开，请先连接服务器');
    return result;
  }

  private control(session: Session): Promise<{ client: Client; sftp: SFTPWrapper }> {
    if (!session.control) {
      const connection = (async () => {
        const client = await this.openClient(session);
        try {
          const sftp = await sftpCall<SFTPWrapper>(cb => client.sftp(cb));
          trackSftp(sftp);
          client.once('close', () => { if (session.control === connection) session.control = undefined; });
          sftp.on('error', () => {});
          return { client, sftp };
        } catch (error) { client.destroy(); throw error; }
      })();
      session.control = connection;
      void connection.catch(() => { if (session.control === connection) session.control = undefined; });
    }
    return session.control;
  }

  private async operation<T>(request: RemoteRequest, op: string, extra: Record<string, unknown> = {}): Promise<T> {
    const session = this.session(request.sessionId);
    const { client } = await this.control(session);
    return runRemoteOperation(client, op, { path: validPath(request.path), ...extra }, { elevated: request.elevated, sudoPassword: request.sudoPassword });
  }

  async remoteList(request: RemoteRequest): Promise<FileListing> {
    if (request.elevated) return this.operation(request, 'list');
    try {
      const { sftp } = await this.control(this.session(request.sessionId));
      const absolute = await sftpCall<string>(cb => sftp.realpath(validPath(request.path), cb));
      const files = await sftpCall<import('ssh2').FileEntry[]>(cb => sftp.readdir(absolute, cb));
      return { path: absolute, entries: files.filter(file => file.filename !== '.' && file.filename !== '..').map(file => {
        if (/[\0/]/.test(file.filename)) throw new Error('服务器返回无效文件名');
        const kind = file.attrs.mode & 0o170000;
        return { name: file.filename, path: path.posix.join(absolute, file.filename), type: kind === 0o120000 ? 'symlink' : kind === 0o040000 ? 'directory' : 'file', size: file.attrs.size, modified: file.attrs.mtime * 1000, mode: file.attrs.mode & 0o7777, owner: String(file.attrs.uid), group: String(file.attrs.gid) };
      }) };
    } catch (error) { throw remoteError(error); }
  }

  async readFile(request: RemoteRequest): Promise<TextFile> {
    if (request.elevated) return this.operation(request, 'read');
    const { sftp } = await this.control(this.session(request.sessionId));
    let handle: Buffer | undefined;
    try {
      const attributes = await remoteStat(sftp, validPath(request.path));
      if (!attributes?.isFile()) throw new Error('文本编辑仅支持普通文件，请先打开符号链接的实际目标');
      handle = await sftpCall<Buffer>(cb => sftp.open(request.path, 'r', cb));
      const opened = await sftpCall<Stats>(cb => sftp.fstat(handle!, cb));
      if (!opened.isFile()) throw new Error('所选对象不是普通文件');
      const buffer = Buffer.alloc(Math.min(opened.size, MAX_TEXT) + 1);
      let done = 0;
      while (done < buffer.length) {
        const bytes = await new Promise<number>((resolve, reject) => sftp.read(handle!, buffer, done, Math.min(64 * 1024, buffer.length - done), done, (error, count) => error ? reject(error) : resolve(count)));
        if (!bytes) break;
        done += bytes;
      }
      const content = buffer.subarray(0, Math.min(done, MAX_TEXT));
      if (content.includes(0)) throw new Error('该文件似乎是二进制文件，不能在文本编辑器中保存');
      const truncated = done > MAX_TEXT || opened.size > MAX_TEXT;
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(content, { stream: truncated }); }
      catch { throw new Error('文本不是 UTF-8 编码，首版编辑器暂不支持此编码'); }
      return { text, truncated };
    } catch (error) { throw remoteError(error); }
    finally { if (handle) await remoteClose(sftp, handle).catch(() => {}); }
  }

  async writeFile(request: RemoteRequest & { text: string }): Promise<void> {
    if (request.elevated) return this.operation(request, 'write', { text: request.text });
    if (typeof request.text !== 'string' || request.text.includes('\0')) throw new Error('请输入不含 NUL 字符的文本');
    const data = Buffer.from(request.text, 'utf8');
    if (data.length > MAX_TEXT) throw new Error('文本编辑最多支持 2 MiB，请使用文件传输');
    const { sftp } = await this.control(this.session(request.sessionId));
    const target = validPath(request.path);
    const temporary = path.posix.join(path.posix.dirname(target), `.gooeshell-edit-${randomUUID()}`);
    let handle: Buffer | undefined;
    let created = false;
    try {
      const previous = await remoteStat(sftp, target);
      if (previous && !previous.isFile()) throw new Error('不能覆盖目录或符号链接');
      handle = await sftpCall<Buffer>(cb => sftp.open(temporary, 'wx', { mode: 0o600 }, cb));
      created = true;
      for (let offset = 0; offset < data.length; offset += 64 * 1024) {
        const length = Math.min(64 * 1024, data.length - offset);
        await new Promise<void>((resolve, reject) => sftp.write(handle!, data, offset, length, offset, error => error ? reject(error) : resolve()));
      }
      if (previous) {
        const temporaryAttrs = await sftpCall<Stats>(cb => sftp.fstat(handle!, cb));
        if (temporaryAttrs.uid !== previous.uid || temporaryAttrs.gid !== previous.gid) {
          await new Promise<void>((resolve, reject) => sftp.fchown(handle!, previous.uid, previous.gid, error => error ? reject(error) : resolve()));
        }
        await new Promise<void>((resolve, reject) => sftp.fchmod(handle!, previous.mode & 0o7777, error => error ? reject(error) : resolve()));
      }
      await new Promise<void>((resolve, reject) => sftp.close(handle!, error => error ? reject(error) : resolve()));
      handle = undefined;
      const current = await remoteStat(sftp, target);
      if (previous ? !current || !sameFile(previous, current) : !!current) throw new Error('文件在编辑期间发生变化，本次保存已停止');
      if (previous) {
        try { await new Promise<void>((resolve, reject) => sftp.ext_openssh_rename(temporary, target, error => error ? reject(error) : resolve())); }
        catch (error) { if ((error as { code?: number }).code === 8 || /not supported/i.test(message(error))) throw new Error('服务器不支持原子替换文件，未覆盖原文件。可另存为新文件或使用 sudo 编辑。'); throw error; }
      } else await new Promise<void>((resolve, reject) => sftp.rename(temporary, target, error => error ? reject(error) : resolve()));
      created = false;
    } catch (error) { throw remoteError(error); }
    finally {
      if (handle) await remoteClose(sftp, handle).catch(() => {});
      if (created && !isSftpClosed(sftp)) await new Promise<void>(resolve => sftp.unlink(temporary, () => resolve()));
    }
  }

  private async textSnapshot(sftp: SFTPWrapper, target: string): Promise<{ data: Buffer; info: Stats; truncated: boolean; revision: string }> {
    const initial = await remoteStat(sftp, target);
    if (!initial) throw textConflict();
    if (!initial.isFile()) throw new Error('文本编辑仅支持普通文件，请先打开符号链接的实际目标');
    let handle: Buffer | undefined;
    try {
      handle = await sftpCall<Buffer>(cb => sftp.open(target, 'r', cb));
      const opened = await sftpCall<Stats>(cb => sftp.fstat(handle!, cb));
      if (!opened.isFile() || !sameFile(initial, opened)) throw textConflict();
      const buffer = Buffer.alloc(Math.min(opened.size, MAX_TEXT) + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = await new Promise<number>((resolve, reject) => sftp.read(handle!, buffer, length, Math.min(64 * 1024, buffer.length - length), length, (error, bytes) => error ? reject(error) : resolve(bytes)));
        if (!count) break;
        length += count;
      }
      const after = await sftpCall<Stats>(cb => sftp.fstat(handle!, cb));
      const current = await remoteStat(sftp, target);
      if (!current?.isFile() || !sameFile(opened, after) || !sameFile(after, current)) throw textConflict();
      const truncated = length > MAX_TEXT || after.size > MAX_TEXT;
      const data = buffer.subarray(0, Math.min(length, MAX_TEXT));
      return { data, info: after, truncated, revision: textRevision(data, textMetadata(after), truncated) };
    } finally { if (handle) await remoteClose(sftp, handle).catch(() => {}); }
  }

  async readTextFile(request: RemoteRequest & { encoding?: EditorEncoding }): Promise<EditableTextFile> {
    if (request.elevated) {
      const raw = await this.operation<{ data: string; truncated: boolean; revision: string; size: number }>(request, 'readBytes');
      return decodeEditableText(Buffer.from(raw.data, 'base64'), { ...raw, encoding: request.encoding });
    }
    try {
      const { sftp } = await this.control(this.session(request.sessionId));
      const snapshot = await this.textSnapshot(sftp, validPath(request.path));
      return decodeEditableText(snapshot.data, { encoding: request.encoding, truncated: snapshot.truncated, revision: snapshot.revision, size: snapshot.info.size });
    } catch (error) { throw remoteError(error); }
  }

  async writeTextFile(request: RemoteRequest & { text: string; encoding: EditorEncoding; expectedRevision: string; bom?: boolean }): Promise<TextWriteResult> {
    validateExpectedRevision(request.expectedRevision);
    const data = encodeEditableText(request.text, request.encoding, request.bom);
    const session = this.session(request.sessionId);
    const target = validPath(request.path);
    const key = `remote:${targetEndpoint(session)}:${session.profile.username}:${session.fingerprint}:${path.posix.normalize(target)}`;
    return serializeTextWrite(key, async () => {
      if (request.elevated) return this.operation<TextWriteResult>(request, 'writeBytes', { data: data.toString('base64'), expectedRevision: request.expectedRevision });
      const { sftp } = await this.control(session);
      const baseline = async () => {
        const info = await remoteStat(sftp, target);
        if (!info) {
          if (request.expectedRevision === 'missing') return undefined;
          throw textConflict();
        }
        const snapshot = await this.textSnapshot(sftp, target);
        if (snapshot.revision !== request.expectedRevision) throw textConflict();
        return snapshot;
      };
      const temporary = path.posix.join(path.posix.dirname(target), `.gooeshell-edit-${randomUUID()}`);
      let handle: Buffer | undefined;
      let created = false;
      try {
        const previous = await baseline();
        handle = await sftpCall<Buffer>(cb => sftp.open(temporary, 'wx', { mode: 0o600 }, cb));
        created = true;
        for (let offset = 0; offset < data.length; offset += 64 * 1024) {
          const length = Math.min(64 * 1024, data.length - offset);
          await new Promise<void>((resolve, reject) => sftp.write(handle!, data, offset, length, offset, error => error ? reject(error) : resolve()));
        }
        if (previous) {
          const attrs = await sftpCall<Stats>(cb => sftp.fstat(handle!, cb));
          if (attrs.uid !== previous.info.uid || attrs.gid !== previous.info.gid) {
            await new Promise<void>((resolve, reject) => sftp.fchown(handle!, previous.info.uid, previous.info.gid, error => error ? reject(error) : resolve()));
          }
          await new Promise<void>((resolve, reject) => sftp.fchmod(handle!, previous.info.mode & 0o7777, error => error ? reject(error) : resolve()));
        }
        const written = await sftpCall<Stats>(cb => sftp.fstat(handle!, cb));
        await new Promise<void>((resolve, reject) => sftp.close(handle!, error => error ? reject(error) : resolve()));
        handle = undefined;
        await baseline();
        if (previous) {
          try { await new Promise<void>((resolve, reject) => sftp.ext_openssh_rename(temporary, target, error => error ? reject(error) : resolve())); }
          catch (error) {
            if ((error as { code?: number }).code === 8 || /not supported/i.test(message(error))) throw new Error('服务器不支持原子替换文件，未覆盖原文件。可保存本地副本或使用 sudo 编辑。');
            throw error;
          }
        } else await new Promise<void>((resolve, reject) => sftp.rename(temporary, target, error => error ? reject(error) : resolve()));
        created = false;
        return { revision: textRevision(data, textMetadata(written)), size: data.length };
      } catch (error) { throw remoteError(error); }
      finally {
        if (handle) await remoteClose(sftp, handle).catch(() => {});
        if (created && !isSftpClosed(sftp)) await new Promise<void>(resolve => sftp.unlink(temporary, () => resolve()));
      }
    });
  }

  async chmod(request: RemoteRequest & { mode: number }): Promise<void> {
    const mode = modeValue(request.mode);
    if (request.elevated) return this.operation(request, 'chmod', { mode });
    try {
      const { sftp } = await this.control(this.session(request.sessionId));
      const attrs = await remoteStat(sftp, validPath(request.path));
      if (!attrs || attrs.isSymbolicLink()) throw new Error('不能修改不存在的文件或符号链接的权限');
      await new Promise<void>((resolve, reject) => sftp.chmod(request.path, (attrs.mode & 0o7000) | mode, error => error ? reject(error) : resolve()));
    } catch (error) { throw remoteError(error); }
  }

  async runFile(request: RemoteRequest & { makeExecutable: boolean }): Promise<CommandResult> {
    return this.operation(request, 'run', { makeExecutable: request.makeExecutable });
  }

  async mkdir(request: RemoteRequest): Promise<void> {
    request = { ...request, path: remoteMutationPath(request.path) };
    if (request.elevated) return this.operation(request, 'mkdir');
    try {
      const { sftp } = await this.control(this.session(request.sessionId));
      await new Promise<void>((resolve, reject) => sftp.mkdir(validPath(request.path), { mode: 0o755 }, error => error ? reject(error) : resolve()));
    } catch (error) { throw remoteError(error); }
  }

  async createFile(request: RemoteRequest): Promise<void> {
    request = { ...request, path: remoteMutationPath(request.path) };
    if (request.elevated) return this.operation(request, 'create');
    try {
      const { sftp } = await this.control(this.session(request.sessionId));
      // SSH_FXF_EXCL is enforced by the server, including when the target is a link.
      const handle = await sftpCall<Buffer>(cb => sftp.open(request.path, 'wx', { mode: 0o644 }, cb));
      await remoteClose(sftp, handle);
    } catch (error) { throw remoteError(error); }
  }

  async removeFile(request: RemoteRequest & { recursive: boolean }): Promise<void> {
    request = { ...request, path: remoteMutationPath(request.path) };
    if (typeof request.recursive !== 'boolean') throw new Error('必须明确是否删除目录及其中的全部内容');
    if (request.elevated) return this.operation(request, 'remove', { recursive: request.recursive });
    try {
      const { sftp } = await this.control(this.session(request.sessionId));
      const info = await remoteStat(sftp, request.path);
      if (!info) throw new Error('目标已不存在，请刷新目录');
      if (info.isDirectory()) {
        // SFTP v3 cannot pin directory handles for no-follow recursion. Use the
        // fixed helper for recursive trees rather than risk walking a swapped link.
        if (request.recursive) return this.operation(request, 'remove', { recursive: true });
        await new Promise<void>((resolve, reject) => sftp.rmdir(request.path, error => error ? reject(error) : resolve()));
      } else await new Promise<void>((resolve, reject) => sftp.unlink(request.path, error => error ? reject(error) : resolve()));
    } catch (error) { throw remoteError(error); }
  }

  async rename(request: RemoteRequest & { destination: string }): Promise<void> {
    if (request.elevated) return this.operation(request, 'rename', { destination: validPath(request.destination) });
    try {
      const { sftp } = await this.control(this.session(request.sessionId));
      if (await remoteStat(sftp, validPath(request.destination))) throw new Error('目标已存在，未覆盖');
      await new Promise<void>((resolve, reject) => sftp.rename(validPath(request.path), request.destination, error => error ? reject(error) : resolve()));
    } catch (error) { throw remoteError(error); }
  }

  private transferRecords=new Map<string,TransferInfo>();
  private readonly finishedTransfers = new Set<string>();
  private readonly transferWaiters = new Map<string, {
    transferId: string; finish: (info: TransferInfo) => void; cancel: () => void;
  }>();
  private serverTransferQueue:Promise<unknown>=Promise.resolve();
  listTransfers({ sessionId }: { sessionId?: string }): TransferInfo[] {
    const records = [...this.transferRecords.values()].reverse();
    return structuredClone(records.filter(info => !sessionId || info.sessionId === sessionId || info.targetSessionId === sessionId));
  }
  readTransfer(id:string):TransferInfo{
    const info=this.transferRecords.get(id);if(!info)throw new Error('传输任务不存在或已过期');
    return structuredClone(info);
  }
  async waitTransfer({ requestId, transferId, timeoutMs }: { requestId: string; transferId: string; timeoutMs: number }): Promise<TransferInfo & { timedOut: boolean }> {
    const current = this.readTransfer(transferId);
    if (transferFinished(current)) return { ...current, timedOut: false };
    if (this.transferWaiters.has(requestId)) throw new Error('重复的传输等待请求');
    return new Promise((resolve, reject) => {
      const clear = () => { clearTimeout(timer); this.transferWaiters.delete(requestId); };
      const timer = setTimeout(() => {
        clear();
        resolve({ ...this.readTransfer(transferId), timedOut: true });
      }, timeoutMs);
      this.transferWaiters.set(requestId, {
        transferId,
        finish: info => { clear(); resolve({ ...structuredClone(info), timedOut: false }); },
        cancel: () => { clear(); reject(new Error('已取消等待传输结果')); },
      });
    });
  }
  private transferEvent(info:TransferInfo){
    this.transferRecords.set(info.id,structuredClone(info));
    if (transferFinished(info)) {
      this.finishedTransfers.add(info.id);
      if (this.finishedTransfers.size > 200) {
        const oldest = this.finishedTransfers.values().next().value!;
        this.finishedTransfers.delete(oldest);
        this.transferRecords.delete(oldest);
      }
      for (const waiter of this.transferWaiters.values()) if (waiter.transferId === info.id) waiter.finish(info);
    }
    this.emit({type:'transfer',transfer:{...info}});
  }
  serverTransfer(request:ServerTransferRequest,origin:TransferInfo['origin']='manual'):string{
    const source=this.session(request.sessionId),target=this.session(request.targetSessionId);
    if(source.id===target.id)throw new Error('请选择另一台目标服务器');
    for(const value of [request.source,request.destinationDir])if(!value?.startsWith('/')||value.length>2048||/[\0\r\n]/.test(value))throw new Error('服务器路径必须是无换行的绝对路径');
    if(request.route!==undefined&&!['auto','push','pull'].includes(request.route))throw new Error('传输路线无效');
    if(!source.terminalClient||!target.terminalClient||!source.fingerprint||!target.fingerprint)throw new Error('请先完成两台服务器的连接与指纹确认');
    if([...this.jobs.values()].filter(job=>job.info.direction==='server').length>=100)throw new Error('服务器传输队列已满，请等待现有任务完成');
    const endpoint=(session:Session)=>({client:session.terminalClient!,host:session.profile.host.replace(/^\[|\]$/g,''),port:session.profile.port,username:session.profile.username,fingerprint:session.fingerprint!});
    const info: TransferInfo = {
      id: randomUUID(), origin, sessionId: source.id, targetSessionId: target.id, direction: 'server',
      sourceName: source.profile.name, destinationName: target.profile.name, name: path.posix.basename(request.source),
      source: request.source, destination: request.destinationDir, destinationDir: request.destinationDir, total: 0, done: 0, state: 'queued',
    };
    const job:TransferJob={info,abort:new AbortController()};this.jobs.set(info.id,job);
    let last=0;const emit=(force=false)=>{const now=performance.now();if(force||now-last>100){last=now;this.transferEvent(info);}};
    emit(true);
    const run=this.serverTransferQueue.catch(()=>{}).then(async()=>{job.abort.signal.throwIfAborted();info.state='checking';emit(true);await performServerTransfer(endpoint(source),endpoint(target),request,info,job.abort.signal,()=>emit());});
    this.serverTransferQueue=run.then(()=>{info.state='completed';},error=>{info.state=job.abort.signal.aborted?'cancelled':'failed';info.error=(error instanceof Error?error.message:String(error))+(job.abort.signal.aborted?'；请检查目标目录，未提交时可重新发起续传':'');}).finally(()=>{info.bytesPerSecond=undefined;this.jobs.delete(info.id);emit(true);});
    job.completion=this.serverTransferQueue;
    return info.id;
  }
  transferBatch(request: Omit<TransferRequest, 'source'> & {source: string[]}): string[] {
    request.source.forEach(validPath);
    return request.source.map(source => this.transfer({ ...request, source }, 'mcp'));
  }

  private drainTransfers() {
    if (this.transfersPaused || this.stopped) return;
    const sessions = new Map<string, number>();
    let running = 0;
    const count = (id: string) => { running++; sessions.set(id, (sessions.get(id) ?? 0) + 1); };
    for (const job of this.jobs.values()) {
      if (job.info.direction !== 'server' && !job.start) count(job.info.sessionId);
      if (running >= 4) return;
    }
    for (const job of this.jobs.values()) {
      if (!job.start || job.info.individuallyPaused || (sessions.get(job.info.sessionId) ?? 0) >= 2) continue;
      const start = job.start;
      job.start = undefined;
      count(job.info.sessionId);
      start();
      if (running >= 4) break;
    }
  }

  pauseTransfers(paused: boolean) {
    this.transfersPaused = paused;
    for (const job of this.jobs.values()) this.updatePause(job);
    this.drainTransfers();
  }

  pauseTransfer(id: string, paused: boolean) {
    const job = this.jobs.get(id);
    if (!job || job.abort.signal.aborted || transferFinished(job.info)) throw new Error('传输任务不存在或已结束');
    if (job.info.mode !== 'direct') throw new Error('仅普通上传和下载支持单独暂停');
    job.info.individuallyPaused = paused;
    this.updatePause(job);
    this.transferEvent(job.info);
    this.drainTransfers();
  }

  private updatePause(job: TransferJob) {
    const paused = this.transfersPaused || !!job.info.individuallyPaused;
    if (job.start) {
      job.info.paused = paused;
      this.transferEvent(job.info);
    } else if (paused !== !!job.info.paused) job.resume?.();
  }

  setTransferRate(bytesPerSecond: number) {
    if (!Number.isSafeInteger(bytesPerSecond) || bytesPerSecond < 0) throw new Error('传输限速必须是非负整数');
    if (this.transferRate === bytesPerSecond) return;
    this.transferRate = bytesPerSecond;
    for (const job of this.jobs.values()) if (!job.info.paused) job.resume?.();
  }

  private pausePoint(job: TransferJob, sftp?: SFTPWrapper, bytes = 0): Promise<void> | undefined {
    const paused = this.transfersPaused || !!job.info.individuallyPaused;
    if (job.abort.signal.aborted || (!paused && (!bytes || !this.transferRate))) return;
    // A queue change, rate change or cancellation wakes the same interruptible wait.
    let elapsed = false;
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const resume = () => {
        clearTimeout(timer);
        sftp?.removeListener('end', resume);
        sftp?.removeListener('close', resume);
        job.resume = undefined;
        if (sftp && isSftpClosed(sftp)) return reject(new Error('文件连接已断开，未完成的 .gooeshell.part 文件已保留'));
        if (paused) {
          job.info.paused = false;
          this.transferEvent(job.info);
        }
        resolve();
      };
      if (sftp && isSftpClosed(sftp)) return resume();
      job.resume = resume;
      sftp?.once('end', resume);
      sftp?.once('close', resume);
      if (paused) {
        job.info.paused = true;
        job.info.bytesPerSecond = undefined;
        this.transferEvent(job.info);
      } else timer = setTimeout(() => { elapsed = true; resume(); }, Math.ceil(bytes * 1000 / this.transferRate));
    }).then(() => elapsed ? undefined : this.pausePoint(job, sftp, bytes));
  }

  transfer(request: TransferRequest, origin: TransferInfo['origin'] = 'manual'): string {
    const session = this.session(request.sessionId);
    if (request.elevated) throw new Error('本版暂不支持 sudo 大文件传输。请先传入自己有权限的目录；没有执行任何上传或下载。');
    if (request.direction !== 'upload' && request.direction !== 'download') throw new Error('无效的传输方向');
    if (request.mode !== undefined && request.mode !== 'direct' && request.mode !== 'archive') throw new Error('无效的传输方式');
    validPath(request.source); validPath(request.destinationDir);
    request = { ...request, mode: request.mode ?? 'direct' };
    const upload = request.direction === 'upload';
    const info: TransferInfo = {
      id: randomUUID(), origin, sessionId: session.id, direction: request.direction, mode: request.mode,
      sourceName: upload ? '本地' : session.profile.name, destinationName: upload ? session.profile.name : '本地',
      name: upload ? path.basename(request.source) : path.posix.basename(request.source),
      source: request.source, destination: request.destinationDir, destinationDir: request.destinationDir, total: 0, done: 0, state: 'queued',
    };
    const job: TransferJob = { info, abort: new AbortController() };
    this.jobs.set(info.id, job);
    let last = 0;
    const emit = (force = false) => {
      const now = performance.now();
      if (force || now - last > 100) { last = now; this.transferEvent(info); }
    };
    const attempt = async () => {
        job.client = await this.openClient(session, job.abort.signal);
        if (job.abort.signal.aborted) throw new Error('已取消');
        const sftp = await abortable(sftpCall<SFTPWrapper>(cb => job.client!.sftp((error, channel) => {
          if (channel) { trackSftp(channel); channel.on('error', () => {}); }
          cb(error, channel);
        })), job.abort.signal);
        sftp.on('error', () => {});
        if (request.mode === 'archive') {
          await performArchiveTransfer(job.client, sftp, request, info, job.abort.signal, emit,
            targetEndpoint(session), message => this.emit({ type: 'notice', message }));
        } else await performSftpTransfer(sftp, request, info, job.abort.signal, emit, targetEndpoint(session), createTransferHash(sftp, job.client),
          bytes => this.pausePoint(job, sftp, bytes), () => this.transferRate > 0);
    };
    job.start = async () => {
      try {
        for (;;) {
          try { await attempt(); break; }
          catch (error) {
            const retries = info.retryAttempt ?? 0;
            if (request.mode !== 'direct' || !request.resume || retries >= 2 || info.paused || this.stopped
              || session.closed || job.abort.signal.aborted || !transferDisconnected(error)) throw error;
            job.client?.destroy(); job.client = undefined;
            info.retryAttempt = retries + 1;
            info.state = 'queued';
            info.bytesPerSecond = undefined;
            info.verification = undefined;
            emit(true);
            await delay(300 * info.retryAttempt, undefined, { signal: job.abort.signal });
            await this.pausePoint(job);
            job.abort.signal.throwIfAborted();
            if (this.stopped || session.closed) throw error;
          }
        }
        info.state = 'completed';
      } catch (error) {
        info.state = job.abort.signal.aborted ? 'cancelled' : 'failed';
        info.error = job.abort.signal.aborted ? (request.mode === 'archive' ? '打包传输已取消，再次尝试会重新打包' : '传输已取消，可校验 .gooeshell.part 后续传') : remoteError(error).message;
      } finally {
        info.bytesPerSecond = undefined;
        info.paused = false;
        info.individuallyPaused = false;
        job.client?.destroy();
        this.jobs.delete(info.id);
        emit(true);
        this.drainTransfers();
      }
    };
    if (this.transfersPaused) info.paused = true;
    emit(true);
    this.drainTransfers();
    return info.id;
  }

  cancelTransfer(id: string): void {
    const job = this.jobs.get(id);
    if (!job || job.abort.signal.aborted) return;
    job.abort.abort();
    if (job.start) {
      job.info.state = 'cancelled';
      job.info.paused = false;
      job.info.individuallyPaused = false;
      this.jobs.delete(id);
      this.transferEvent(job.info);
      return;
    }
    job.resume?.();
    if(job.info.direction==='server'&&job.info.state==='queued'){job.info.state='cancelled';this.jobs.delete(id);this.transferEvent(job.info);}
    job.info.bytesPerSecond = undefined;
    this.emit({ type: 'transfer', transfer: { ...job.info } });
    if (job.info.mode !== 'archive') job.client?.destroy();
  }

  bridgeExec(request:BridgeCommand&{requestId:string;password?:string}){
    return this.bridgeOperation(request,(client,encoding,signal)=>executeBridgeCommand(client,request,encoding,signal,request.password));
  }
  bridgeStartTask(request:BridgeTaskStart&{requestId:string;password?:string}){
    return this.bridgeOperation(request,(client,encoding,signal)=>startBridgeTask(client,request,encoding,signal,request.password));
  }
  bridgeListTasks(request:{sessionId:string;requestId:string}){
    return this.bridgeOperation(request,(client,encoding,signal)=>listBridgeTasks(client,request,encoding,signal));
  }
  bridgeReadTask(request:BridgeTaskRead&{requestId:string}){
    return this.bridgeOperation(request,(client,encoding,signal)=>readBridgeTask(client,request,encoding,signal));
  }
  bridgeStopTask(request:BridgeTaskRead&{requestId:string;password?:string}){
    return this.bridgeOperation(request,(client,encoding,signal)=>stopBridgeTask(client,request,encoding,signal,request.password));
  }
  bridgeReadLog(request:BridgeLogRead&{requestId:string}){
    return this.bridgeOperation(request,(client,encoding,signal)=>readBridgeLog(client,request,encoding,signal));
  }
  private async bridgeOperation<T>(request:{sessionId:string;requestId:string},run:(client:Client,encoding:string,signal:AbortSignal)=>Promise<T>):Promise<T>{
    const session=this.session(request.sessionId);
    if(!session.terminalClient||this.bridgeJobs.size>=8||this.bridgeJobs.has(request.requestId))throw new Error('MCP 命令暂不可用，请稍后重试');
    const controller=new AbortController(),cancel=()=>controller.abort();
    this.bridgeJobs.set(request.requestId,controller);session.abort.signal.addEventListener('abort',cancel,{once:true});
    try{return await run(session.terminalClient,session.profile.encoding,controller.signal);}
    finally{this.bridgeJobs.delete(request.requestId);session.abort.signal.removeEventListener('abort',cancel);}
  }
  cancelBridgeExec(id:string):void{
    this.bridgeJobs.get(id)?.abort();
    this.transferWaiters.get(id)?.cancel();
  }

  terminalCwd(request: {sessionId: string}): Promise<TerminalDirectory> {
    const session = this.session(request.sessionId);
    if (!session.terminalClient || !session.shell) throw new Error('当前终端尚未就绪');
    // Query this transport's own PTY; a separate SFTP connection cannot identify
    // which terminal to follow. Coalesce requests without touching input/output.
    if (!session.directoryProbe) {
      const probe = readTerminalDirectory(session.terminalClient, session.abort.signal);
      session.directoryProbe = probe;
      void probe.finally(() => { if (session.directoryProbe === probe) session.directoryProbe = undefined; }).catch(() => {});
    }
    return session.directoryProbe;
  }

  terminalInput(id: string, data: string): void {
    const session = this.sessions.get(id);
    if (!session?.shell || session.closed || typeof data !== 'string') return;
    session.shell.write(session.profile.encoding === 'utf8' ? Buffer.from(data, 'utf8') : iconv.encode(data, session.profile.encoding));
  }

  async terminalSecretInput(id:string,data:string):Promise<void>{
    const session=this.session(id);
    if(!session.shell||session.shell.destroyed||!session.shell.writable)throw new Error('此 SSH 会话已断开，请先连接服务器');
    if(typeof data!=='string'||!data||data.length>16385)throw new Error('密码输入内容无效');
    const encoded=session.profile.encoding==='utf8'?Buffer.from(data,'utf8'):iconv.encode(data,session.profile.encoding);
    const roundTrip=session.profile.encoding==='utf8'?encoded.toString('utf8'):iconv.decode(encoded,session.profile.encoding);
    if(roundTrip!==data){encoded.fill(0);throw new Error('当前终端编码无法完整表示密码，请切换 UTF-8 后再输入。');}
    await new Promise<void>((resolve,reject)=>{
      try{session.shell!.write(encoded,(error?:Error|null)=>{encoded.fill(0);error?reject(new Error('密码输入失败，连接可能已断开。')):resolve();});}
      catch{encoded.fill(0);reject(new Error('密码输入失败，连接可能已断开。'));}
    });
  }

  async terminalCommandInput(id:string,command:string,mode:'insert'|'execute',bracketedPaste:boolean):Promise<void>{
    const session=this.session(id);
    if(!session.shell||session.shell.destroyed||!session.shell.writable)throw new Error('此 SSH 会话已断开，请先连接服务器');
    const text=cleanCommandText(command);
    if((mode!=='insert'&&mode!=='execute')||typeof bracketedPaste!=='boolean')throw new Error('命令发送方式无效');
    // Without bracketed paste a newline or tab could execute a partial command or
    // trigger completion before the user is able to review the inserted text.
    if(!bracketedPaste&&/[\n\t]/.test(text))throw new Error('当前终端未启用括号粘贴，无法完整填入多行或含制表符的命令。请回到支持括号粘贴的 Shell 后重试，或改用单行命令。');
    const normalized=text.replace(/\n/g,'\r');
    const data=(bracketedPaste?'\x1b[200~'+normalized+'\x1b[201~':normalized)+(mode==='execute'?'\r':'');
    const encoded=session.profile.encoding==='utf8'?Buffer.from(data,'utf8'):iconv.encode(data,session.profile.encoding);
    const roundTrip=session.profile.encoding==='utf8'?encoded.toString('utf8'):iconv.decode(encoded,session.profile.encoding);
    if(roundTrip!==data)throw new Error('当前终端编码无法完整表示此命令，请切换 UTF-8 后再发送。');
    await new Promise<void>((resolve,reject)=>{
      try{session.shell!.write(encoded,(error?:Error|null)=>error?reject(new Error('命令发送失败，连接可能已断开。')):resolve());}
      catch{reject(new Error('命令发送失败，连接可能已断开。'));}
    });
  }

  terminalBinaryInput(id: string, data: string): void {
    const session = this.sessions.get(id);
    if (!session?.shell || session.closed || typeof data !== 'string') return;
    // xterm.onBinary encodes byte values in JS code units (legacy mouse reports).
    session.shell.write(Buffer.from(data, 'latin1'));
  }

  terminalResize(id: string, cols: number, rows: number): void {
    const session = this.sessions.get(id);
    const shell = session?.shell;
    if (!shell || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > 1000 || rows > 1000) return;
    if (session && (session.terminalCols !== cols || session.terminalRows !== rows)) {
      shell.setWindow(rows, cols, 0, 0);
      session.terminalCols = cols;
      session.terminalRows = rows;
    }
    if (session && !session.terminalReady) {
      session.terminalReady = true;
      shell.resume(); shell.stderr.resume();
    }
  }

  terminalAck(id: string, bytes: number): void {
    const session = this.sessions.get(id);
    if (!session || !Number.isSafeInteger(bytes) || bytes < 0) return;
    session.pendingBytes = Math.max(0, session.pendingBytes - bytes);
    if (session.terminalReady && session.pendingBytes <= LOW_WATER) { session.shell?.resume(); session.shell?.stderr.resume(); }
  }

  private finishSession(session: Session, reason: string): void {
    if (session.closed) return;
    session.closed = true;
    session.abort.abort();
    this.cancelQuestions(session.id);
    for (const [id, job] of this.jobs) if (job.info.sessionId === session.id || job.info.targetSessionId === session.id) this.cancelTransfer(id);
    for (const client of session.clients) client.destroy();
    session.clients.clear();
    for (const stream of session.forwards) stream.destroy();
    session.forwards.clear();
    this.releaseJump(session);
    eraseCredentials(session.credentials); eraseCredentials(session.jumpCredentials);
    session.shell = undefined;
    session.terminalClient = undefined;
    this.sessions.delete(session.id);
    if (!session.ephemeral) this.emit({ type: 'sessionClosed', sessionId: session.id, message: reason });
  }

  private stopServerTransfers(sessionId?:string){
    const pending:Promise<unknown>[]=[];
    for(const [id,job] of this.jobs){
      if(job.info.direction!=='server'||sessionId&&job.info.sessionId!==sessionId&&job.info.targetSessionId!==sessionId)continue;
      const started=job.info.state!=='queued';this.cancelTransfer(id);
      if(started&&job.completion)pending.push(job.completion);
    }
    return pending;
  }
  disconnect(id: string): Promise<void>|void {
    const session = this.sessions.get(id);
    if(session){const pending=this.stopServerTransfers(id);if(pending.length)return Promise.allSettled(pending).then(()=>this.finishSession(session,'已断开连接'));this.finishSession(session,'已断开连接');}
  }

  shutdown(): Promise<void>|void {
    this.stopped = true;
    for (const waiter of this.transferWaiters.values()) waiter.cancel();
    const pending=this.stopServerTransfers();
    for(const id of this.attempts.keys())this.cancelConnect(id);
    for(const id of this.keyAttempts.keys())this.cancelSshKeyPush(id);
    const finish=()=>{for (const session of this.sessions.values()) this.finishSession(session, '应用正在退出');for (const jump of this.jumps) this.closeJump(jump, '应用正在退出');};
    if(pending.length)return Promise.allSettled(pending).then(finish);finish();
  }
}
