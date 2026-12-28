import React from 'react';
import { createRoot } from 'react-dom/client';
import App from '../../src/renderer/App';
import { api, isPreview } from '../../src/renderer/api';
import type { AppEvent, ExternalEdit, FileEntry, FileListing, HostProfile, RemoteRequest, TransferInfo } from '../../src/shared/types';
import '../../src/renderer/styles.css';
import '../../src/renderer/terminal-fonts.css';

if (!isPreview) throw new Error('This fixture requires the isolated demo API');
const originalInitial = api.initial;
const profiles: HostProfile[] = ['a', 'b'].map(id => ({ id: `fixture-${id}`, name: `测试服务器 ${id.toUpperCase()}`, host: `192.0.2.${id === 'a' ? '10' : '11'}`, port: 22, username: 'fixture', auth: 'agent', rememberHost: true, encoding: 'utf8' }));
await api.deleteConnection('preview');
for (const profile of profiles) await api.saveConnection({ profile, favorite: true });
const listeners = new Set<(event: AppEvent) => void>();
type Request = RemoteRequest & { side?: 'local' | 'remote'; destination?: string; recursive?: boolean };
const calls: Array<{ method: string; request: Record<string, unknown> }> = [];
const volumes = new Map<string, Map<string, FileEntry>>();
let connectionIndex = 0;
const parents = (value: string) => value.replace(/[\\/][^\\/]+$/, '') || '/';
const rootFor = (sessionId: string) => sessionId.includes('fixture-b') ? '/home/b' : '/home/a';
const profileName = (id: string) => profiles.find(profile => id.includes(profile.id))?.name;
function volume(sessionId: string, side = 'remote') {
  const key = side === 'local' ? 'local' : sessionId;
  let entries = volumes.get(key);
  if (!entries) {
    entries = new Map(); volumes.set(key, entries);
    const base = side === 'local' ? 'C:\\Fixture' : rootFor(sessionId), separator = side === 'local' ? '\\' : '/';
    for (const [name, type] of [['docs', 'directory'], ['locked', 'directory'], ['alpha.txt', 'file'], ['beta.txt', 'file']] as const) {
      const path = base + separator + name;
      entries.set(path, { name, path, type, size: type === 'file' ? (name === 'alpha.txt' ? 2048 : 12) : 0, modified: name === 'beta.txt' ? 1_788_940_800_000 : 1_789_027_200_000, mode: type === 'file' ? (name === 'alpha.txt' ? 0o100644 : 0o100600) : 0o40755 });
    }
    const nested = base + separator + 'docs' + separator + 'nested.txt';
    entries.set(nested, { name: 'nested.txt', path: nested, type: 'file', size: 5, modified: 1_789_027_200_000, mode: 0o100644 });
  }
  return entries;
}
let held: (() => void) | undefined;
const control = {
  renderSamples: [] as number[],
  calls, denyNext: '', denyPath: '', holdNext: '', held: false, cwd: {} as Record<string, string>, cwdFailures: {} as Record<string, number>,
  chosenFiles: [] as string[], transfers: [] as TransferInfo[], external: [] as ExternalEdit[],
  release: () => { held?.(); held = undefined; control.held = false; },
  emit: (event: AppEvent) => listeners.forEach(listener => listener(event)),
  transferState: (id: string, state: TransferInfo['state'], done = 0, total = 0) => { const transfer = control.transfers.find(item => item.id === id)!; Object.assign(transfer, { state, done, total }); control.emit({ type: 'transfer', transfer: { ...transfer } }); },
  entries: (sessionId: string, side = 'remote') => [...volume(sessionId, side).keys()],
  entry: (sessionId: string, path: string, side = 'remote') => volume(sessionId, side).get(path),
  populateDirectory: (sessionId: string, count: number, side = 'remote') => {
    const entries = volume(sessionId, side), base = side === 'local' ? 'C:\\Fixture' : rootFor(sessionId), separator = side === 'local' ? '\\' : '/';
    entries.clear();
    for (let index = 0; index < count; index++) {
      const name = `file-${String(index).padStart(5, '0')}.txt`, path = base + separator + name;
      entries.set(path, { name, path, type: 'file', size: count - index, modified: 1_789_027_200_000 + index * 1000, mode: 0o100644 });
    }
  },
};
async function record(method: string, request: Request) {
  calls.push({ method, request: { ...request } });
  if (control.holdNext === method) { control.holdNext = ''; control.held = true; await new Promise<void>(resolve => { held = resolve; }); }
  if (control.denyNext === method && (!control.denyPath || control.denyPath === request.path) && !request.elevated) { control.denyNext = ''; control.denyPath = ''; throw new Error('PERMISSION_DENIED: fixture requires sudo'); }
}
async function list(request: Request): Promise<FileListing> {
  await record(request.side === 'local' ? 'localList' : 'remoteList', request);
  const path = !request.path || request.path === '.' ? rootFor(request.sessionId) : request.path;
  return { path, entries: [...volume(request.sessionId, request.side).values()].filter(entry => parents(entry.path) === path).map(entry => ({ ...entry })) };
}
async function create(request: Request, type: 'file' | 'directory') {
  await record(type === 'file' ? 'createFile' : 'mkdir', request);
  const entries = volume(request.sessionId, request.side);
  if (entries.has(request.path)) throw new Error('文件已存在');
  const name = request.path.split(/[\\/]/).at(-1)!;
  entries.set(request.path, { name, path: request.path, type, size: 0, modified: Date.now(), mode: type === 'file' ? 0o100644 : 0o40755 });
}
api.initial = async () => ({ ...(await originalInitial()), localHome: 'C:\\Fixture' });
api.connect = async request => { const id = `${request.profile.id}-${++connectionIndex}`; calls.push({ method: 'connect', request: { sessionId: id, profileId: request.profile.id } }); volume(id); return { id, profile: request.profile }; };
api.onEvent = listener => { listeners.add(listener); return () => { listeners.delete(listener); }; };
api.disconnect = async sessionId => control.emit({ type: 'sessionClosed', sessionId, message: 'fixture disconnected' });
api.localList = path => list({ sessionId: '', path, side: 'local' });
api.remoteList = request => list({ ...request, side: 'remote' });
api.readTextFile = async request => {
  calls.push({ method: 'readTextFile', request: { ...request } });
  return {text: request.side === 'local' ? '第一行\n本机内容' : '第一行\n另一份内容', revision: 'fixture', size: 21, truncated: false, encoding: 'utf8', lineEnding: 'lf', bom: false};
};
api.chooseFiles = async options => { await record('chooseFiles', { sessionId: '', path: '', ...options }); return [...control.chosenFiles]; };
api.externalEdits = async () => [...control.external];
api.openExternalEditor = async request => {
  calls.push({ method: 'openExternalEditor', request: { ...request } });
  if (request.side === 'local') return null;
  const edit: ExternalEdit = { id: 'external-fixture', name: 'alpha.txt', path: request.path, localPath: 'C:\\Fixture\\draft.txt', connectionName: '测试服务器 A', state: 'watching', message: '保存后自动回传' };
  control.external = [edit]; control.emit({ type: 'externalEdits', edits: [...control.external] }); return edit;
};
api.compareExternalEdit = async id => {
  calls.push({ method: 'compareExternalEdit', request: { id } });
  const file = { truncated: false, encoding: 'utf8' as const, lineEnding: 'lf' as const, size: 20, bom: false };
  return { local: { ...file, text: '# Local saved version', revision: 'a'.repeat(64) }, remote: { ...file, text: '# Server changed version', revision: 'b'.repeat(64) } };
};
api.externalEditAction = async request => {
  calls.push({ method: 'externalEditAction', request: { ...request } });
  if (control.denyNext === 'externalEditAction') { control.denyNext = ''; throw new Error('服务器文件在比较后又有修改，请重新比较'); }
  if (request.action === 'finish') control.external = [];
  else if (['upload', 'reload', 'retry'].includes(request.action)) control.external = control.external.map(edit => ({ ...edit, state: 'watching', message: '已回传；继续监测保存' }));
  control.emit({ type: 'externalEdits', edits: [...control.external] });
};
api.showInFolder = async path => { calls.push({ method: 'showInFolder', request: { path } }); };
api.pauseTransfers = async paused => { calls.push({ method: 'pauseTransfers', request: { paused } }); };
api.pauseTransfer = async (id, paused) => {
  calls.push({ method: 'pauseTransfer', request: { id, paused } });
  const transfer = control.transfers.find(item => item.id === id)!;
  Object.assign(transfer, { paused, individuallyPaused: paused, filesDone: 3, filesTotal: 7 });
  control.emit({ type: 'transfer', transfer: { ...transfer } });
};
api.setTransferRate = async rate => { calls.push({ method: 'setTransferRate', request: { rate } }); };
api.writeClipboard = async text => { calls.push({ method: 'writeClipboard', request: { text } }); };
api.transfer = async request => {
  calls.push({ method: 'transfer', request: { ...request } });
  const name = request.source.split(/[\\/]/).at(-1)!, separator = request.direction === 'upload' ? '/' : '\\';
  const transfer: TransferInfo = { id: `fixture-transfer-${control.transfers.length + 1}`, sessionId: request.sessionId, origin: 'manual', direction: request.direction, mode: request.mode, source: request.source,
    sourceName: request.direction === 'upload' ? '本地' : profileName(request.sessionId),
    destinationName: request.direction === 'download' ? '本地' : profileName(request.sessionId), destinationDir: request.destinationDir, destination: request.destinationDir + separator + name, name, state: 'queued', done: 0, total: 0 };
  control.transfers.push(transfer); control.emit({ type: 'transfer', transfer: { ...transfer } }); return transfer.id;
};
api.serverTransfer = async request => {
  calls.push({method:'serverTransfer',request:{...request}});
  const transfer:TransferInfo={id:`fixture-server-transfer-${control.transfers.length+1}`,sessionId:request.sessionId,targetSessionId:request.targetSessionId,origin:'manual',direction:'server',source:request.source,
    sourceName:profileName(request.sessionId),destinationName:profileName(request.targetSessionId),destinationDir:request.destinationDir,destination:request.destinationDir+'/'+request.source.split('/').at(-1),name:request.source.split('/').at(-1)!,state:'queued',done:0,total:0};
  control.transfers.push(transfer);control.emit({type:'transfer',transfer:{...transfer}});return transfer.id;
};
api.cancelTransfer = async id => {
  calls.push({ method: 'cancelTransfer', request: { id } });
  if (control.denyNext === 'cancelTransfer') { control.denyNext = ''; throw new Error('fixture cancel failed'); }
  if (control.holdNext === 'cancelTransfer') { control.holdNext = ''; control.held = true; await new Promise<void>(resolve => { held = resolve; }); }
  control.transferState(id, 'cancelled');
};
api.mkdir = request => create(request, 'directory');
api.rename = async request => {
  await record('rename', request); const entries = volume(request.sessionId, request.side), entry = entries.get(request.path);
  if (!entry) throw new Error('文件不存在'); if (entries.has(request.destination)) throw new Error('目标已存在');
  entries.delete(request.path); entries.set(request.destination, { ...entry, name: request.destination.split(/[\\/]/).at(-1)!, path: request.destination });
};
Object.assign(api, {
  createFile: (request: Request) => create(request, 'file'),
  removeFile: async (request: Request) => {
    await record('removeFile', request); const entries = volume(request.sessionId, request.side), entry = entries.get(request.path);
    if (!entry) throw new Error('文件不存在');
    const separator = request.side === 'local' ? '\\' : '/';
    if (entry.type === 'directory' && !request.recursive) throw new Error('目录删除必须明确递归');
    for (const path of entries.keys()) if (path === request.path || (entry.type === 'directory' && path.startsWith(request.path + separator))) entries.delete(path);
  },
  terminalCwd: async ({ sessionId }: { sessionId: string }) => { calls.push({ method: 'terminalCwd', request: { sessionId } }); if(control.cwdFailures[sessionId]>0){control.cwdFailures[sessionId]--;throw new Error('TERMINAL_CWD_RETRY: 当前前台进程的目录暂时不可读取');}return { path: control.cwd[sessionId] || rootFor(sessionId), source: 'shell' }; },
});
(window as any).appExplorerFixture = control;
createRoot(document.getElementById('root')!).render(<React.StrictMode><React.Profiler id="explorer-app" onRender={(_id, _phase, duration) => control.renderSamples.push(duration)}><App /></React.Profiler></React.StrictMode>);
