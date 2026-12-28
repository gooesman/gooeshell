import {app,BrowserWindow,dialog,ipcMain,shell,session,clipboard,safeStorage} from 'electron';
import path from 'node:path';
import os from 'node:os';
import {promises as fs} from 'node:fs';
import {Worker} from 'node:worker_threads';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {Store,cleanProfile} from './store';
import {CredentialStore,type CredentialCipher} from './credential-store';
import {IdentityStore} from './identity-store';
import {resolveLoginIdentities,resolveIdentityMetadata,connectionCredentialUpdate} from './identity-resolver';
import {LocalKeyStore} from './local-keys';
import {CommandStore} from './command-store';
import {cleanJumpProfile,jumpCredentialProfile} from './jump-profile';
import {connectionIdentity,connectionConfigurationIdentity} from '../shared/connections';
import {availableFontFamilies,bundledFontFamilies} from '../shared/fonts';
import {readLocalText,readLocalTextFile,readLocalTextRevision,writeLocalTextFile,renameLocalPath} from './local-files';
import {createLocalFile,createLocalDirectory,removeLocalFile} from './file-mutations';
import {listLocalDirectory} from './local-directory';
import {systemFontCatalog} from './font-catalog';
import {configureApplicationMenu} from './application-menu';
import {LocalPtyService} from './local-pty-service';
import {McpBridge} from './mcp-bridge';
import {createBridgeConnection} from './bridge-create-connection';
import {bridgeRemoteText} from './bridge-remote-text';
import {ExternalEditorService} from './external-editor';
import {confirmExternalEditorExit} from './external-editor-close';
import {launchExternalEditor,externalEditorCommand,externalEditorForFile} from './external-editor-launch';
import {checkForUpdate,type UpdatePlatform} from './update-check';
import {downloadUpdate} from './update-download';
import {prepareWindowsUpdate,prepareWindowsRollback,launchWindowsUpdate,discardWindowsUpdate,confirmWindowsUpdate,type WindowsUpdatePlan} from './update-install';
import {cleanInstallation,confirmInstallation,inspectInstallation} from './update-history';
import {encryptBackup,decryptBackup,validateBackupPassword} from './portable-backup';
import {backupCatalog,readPortableConfig,collectPortableConfig,completeBackupKeyPassphrases,importPortableConfig,validatePortableConfig,type PortableConfig} from './portable-config';
import type {UpdateAsset,UpdateRelease} from '../shared/update';
import type {AppEvent,CredentialStatus,CredentialUpdate,FileListing,HostProfile,JumpHostProfile,TransferInfo} from '../shared/types';
let win:BrowserWindow;let worker:Worker;let store:Store;let credentials:CredentialStore;let identities:IdentityStore;let localKeys:LocalKeyStore;let commands:CommandStore;let localPty:LocalPtyService;let shuttingDown=false;let workerAvailable=false;
let identityWrites:Promise<unknown>=Promise.resolve();
let mcpBridge:McpBridge|undefined;
let externalEditor:ExternalEditorService;
let latestUpdate:UpdateRelease|undefined;let updateDownload:AbortController|undefined;
let downloadedUpdate:{file:string;asset:UpdateAsset}|undefined;let pendingUpdate:WindowsUpdatePlan|undefined;let updatePreparing=false;
let updateCleanup=Promise.resolve();
let selectedBackup:string|undefined;let backupPreview:PortableConfig|undefined;
let backupTimer:ReturnType<typeof setTimeout>|undefined;
function clearBackupPreview(){selectedBackup=undefined;backupPreview=undefined;if(backupTimer)clearTimeout(backupTimer);backupTimer=undefined;}
function externalHost(sessionId:string){const profile=sessionProfiles.get(sessionId);if(!profile)throw new Error('请先连接原服务器，再使用外部编辑');return{sessionId,key:JSON.stringify([profile.id,connectionIdentity(profile)]),name:profile.name||`${profile.username}@${profile.host}`};}
function externalResumeHost(id:string){const key=externalEditor.connectionKey(id);for(const sessionId of sessionProfiles.keys()){const host=externalHost(sessionId);if(host.key===key)return host;}throw new Error('请先连接原服务器，再恢复回传');}
const bridgeSessions=new Set<string>();
function identityMutation<T>(operation:()=>Promise<T>):Promise<T>{const next=identityWrites.catch(()=>{}).then(operation);identityWrites=next;return next;}
const sessionLoginPasswords=new Map<string,string>();
const keyAttempts=new Map<string,{cancelled:boolean;started:boolean;profileId:string}>();
const verifiedKeys=new Map<string,{profile:HostProfile;keyId:string;expires:number;wasKnown:boolean;identityVersion?:number;jumpIdentityVersion?:number}>();
// Electron scopes this lock to userData. Different test/portable data directories
// stay independent, while two copies using the same catalog cannot lose writes.
// Keep the established application identity for userData, single-instance locking
// and OS credential encryption; the public product name is GooeShell.
app.setName('gooeshell');
const primaryInstance=app.requestSingleInstanceLock();
let activateWhenReady=false;
function activateWindow(){
 if(!win||win.isDestroyed()){activateWhenReady=true;return;}
 activateWhenReady=false;
 if(win.isMinimized())win.restore();
 if(!win.isVisible())win.show();
 win.focus();
}
if(!primaryInstance)app.quit();
else app.on('second-instance',activateWindow);
const sessionProfiles=new Map<string,HostProfile>();
const closedSessions=new Set<string>();
const connectAttempts=new Map<string,{cancelled:boolean;started:boolean;profileId:string}>();
function jumpUpdate(profile:HostProfile,update?:CredentialUpdate):CredentialUpdate|undefined{
 if(update?.jump===undefined)return;
 if(!profile.jumpHost||!update.jump||typeof update.jump!=='object')throw new Error('跳板机密码设置无效');
 const value=update.jump;
 return{remember:value.remember,sudoUsesLogin:true,...(value.password!==undefined?{password:value.password}:{}),...(value.passphrase!==undefined?{passphrase:value.passphrase}:{}),...(value.updateSharedIdentity===true?{updateSharedIdentity:true}:{})};
}
async function assertJumpIdentity(jump:JumpHostProfile){
 const expected=connectionConfigurationIdentity(jumpCredentialProfile(jump));
 if((await store.connections()).some(profile=>profile.jumpHost?.id===jump.id&&connectionConfigurationIdentity(jumpCredentialProfile(profile.jumpHost))!==expected))throw new Error('JUMP_PROFILE_CHANGED: 此跳板机的地址或账号与已保存设置不同，请新建一份跳板机设置后重试。');
}
async function connectionCredentialStatus(input:HostProfile):Promise<CredentialStatus>{
 let profile:HostProfile|undefined;
 try{profile=cleanProfile(input);}catch{}
 if(profile)profile=(await resolveLoginIdentities(identities,await store.resolveConnection(profile),{targetPassword:false,jumpPassword:false})).profile;
 const localStatus=async(profile:HostProfile)=>{try{return await credentials.status(profile);}catch(error){if(!profile.loginIdentityId||!/CREDENTIAL_(STORAGE_UNAVAILABLE|DECRYPT_FAILED)/.test(String(error)))throw error;return{...await credentials.emptyStatus(),remember:'persistent' as const,sudoUsesLogin:false};}};
 const status=profile?await localStatus(profile):await credentials.emptyStatus();
 const library=await identities.list();
 const overlay=(status:CredentialStatus,id?:string)=>{if(!id)return;const identity=library.identities.find(item=>item.id===id);if(!identity)throw new Error('LOGIN_IDENTITY_NOT_FOUND: 所选登录身份已不存在，请重新选择。');if(status.sudoUsesLogin)status.remember=identity.remember;status.hasPassword=identity.hasPassword;status.hasPassphrase=false;if(status.sudoUsesLogin)status.hasSudoPassword=identity.hasPassword;};
 overlay(status,profile?.loginIdentityId);
 if(input?.jumpHost){
  let jump:JumpHostProfile|undefined;try{jump=profile?.jumpHost??cleanJumpProfile(input.jumpHost);}catch{}
  status.jump=jump?await localStatus(jumpCredentialProfile(jump)):await credentials.emptyStatus();
  overlay(status.jump,jump?.loginIdentityId);
 }
 return status;
}
async function resolvedHistory(){const history=await store.history();const profiles=await resolveIdentityMetadata(identities,history.map(entry=>entry.profile));return history.map((entry,index)=>({...entry,profile:profiles[index]}));}
async function prepareAuthentication(input:HostProfile,update?:CredentialUpdate,overrides:{password?:string;passphrase?:string;jumpPassword?:string;jumpPassphrase?:string}={}){
 const resolved=await resolveLoginIdentities(identities,await store.resolveConnection(cleanProfile(input)),{targetPassword:overrides.password===undefined&&update?.password===undefined,jumpPassword:overrides.jumpPassword===undefined&&update?.jump?.password===undefined});
 const profile=resolved.profile,jump=profile.jumpHost&&jumpCredentialProfile(profile.jumpHost);
 if(profile.jumpHost)await assertJumpIdentity(profile.jumpHost);
 let targetUpdate=connectionCredentialUpdate(profile,update),hopUpdate=jump?connectionCredentialUpdate(jump,jumpUpdate(profile,update)):undefined;
 const prepareLocal=async(profile:HostProfile,update:CredentialUpdate|undefined)=>{
  try{return{prepared:await credentials.prepareConnect(profile,update),unavailable:false};}
  catch(error){if(!profile.loginIdentityId||!/CREDENTIAL_(STORAGE_UNAVAILABLE|DECRYPT_FAILED)/.test(String(error)))throw error;return{prepared:await credentials.prepareConnect(profile,{remember:'never',sudoUsesLogin:false}),unavailable:true};}
 };
 const targetLocal=await prepareLocal(profile,targetUpdate),jumpLocal=jump?await prepareLocal(jump,hopUpdate):undefined;
 if(targetLocal.unavailable)targetUpdate=undefined;if(jumpLocal?.unavailable)hopUpdate=undefined;
 const preparedCredentials=targetLocal.prepared,preparedJump=jumpLocal?.prepared;
 const password=overrides.password??(resolved.target?update?.password??resolved.target.password:preparedCredentials.secrets.password);
 const passphrase=overrides.passphrase??preparedCredentials.secrets.passphrase;
 const jumpPassword=overrides.jumpPassword??(resolved.jump?update?.jump?.password??resolved.jump.password:preparedJump?.secrets.password);
 const jumpPassphrase=overrides.jumpPassphrase??preparedJump?.secrets.passphrase;
 for(const secret of [password,passphrase,jumpPassword,jumpPassphrase])if(secret!==undefined&&(typeof secret!=='string'||secret.length>16384||secret.includes('\0')))throw new Error('密码内容无效或过长');
 if(profile.auth==='password'&&!password)throw new Error('AUTH_REQUIRED: 请输入此连接的登录密码。');
 if(profile.jumpHost?.auth==='password'&&!jumpPassword)throw new Error('JUMP_AUTH_REQUIRED: 请输入跳板机的登录密码。');
 return{...resolved,jumpProfile:jump,targetUpdate,hopUpdate,preparedCredentials,preparedJump,password,passphrase,jumpPassword,jumpPassphrase};
}
let editorState={dirty:false,busy:false};let discardEditorApproved=false;
function confirmEditorClose():boolean{
 if(editorState.busy){dialog.showMessageBoxSync(win,{type:'info',title:'文件操作尚未完成',message:'请等待文件操作完成后再关闭。',buttons:['继续等待']});return false;}
 return dialog.showMessageBoxSync(win,{type:'question',title:'未保存的修改',message:'编辑器中有未保存的修改。',detail:'关闭后将丢弃这些修改。可以返回编辑器保存，或另存到本地。',buttons:['返回编辑器','放弃修改并关闭'],defaultId:0,cancelId:0,noLink:true})===1;
}
function shutdown(){if(shuttingDown)return;shuttingDown=true;const updateError=(error:unknown)=>dialog.showErrorBox('更新未完成',`无法启动更新程序，原版本未被修改。${error instanceof Error?error.message:String(error)}`);if(pendingUpdate)try{launchWindowsUpdate(pendingUpdate,process.pid,true,updateError);}catch(error){updateError(error);}const localStop=localPty?.shutdown()??Promise.resolve();const bridgeStop=mcpBridge?.stop()??Promise.resolve();credentials?.clearMemory();identities?.clearMemory();localKeys?.clear();sessionLoginPasswords.clear();verifiedKeys.clear();sessionProfiles.clear();const deadline=setTimeout(()=>{void worker?.terminate();app.exit(0);},8000);void Promise.allSettled([localStop,bridgeStop,externalEditor?.stop(),updateCleanup]).then(async()=>{if(workerAvailable)await remote('shutdown').catch(()=>{});await worker?.terminate();clearTimeout(deadline);app.exit(0);});}
const pending=new Map<string,{resolve:(v:any)=>void,reject:(e:Error)=>void}>();
function remote(method:string,...args:unknown[]):Promise<any>{return new Promise((resolve,reject)=>{if(!workerAvailable){reject(new Error('连接服务暂不可用，请重新启动应用。'));return;}const id=randomUUID();pending.set(id,{resolve,reject});try{worker.postMessage({id,method,args});}catch(error){pending.delete(id);reject(error);}});}
function localPath(value:unknown):string{if(typeof value!=='string'||!value||value.includes('\0'))throw new Error('文件路径无效');return path.resolve(value);}
async function localList(directory:string):Promise<FileListing>{
 return listLocalDirectory(localPath(directory));
}
async function fonts():Promise<string[]>{
 const known=[...bundledFontFamilies];
 if(process.platform!=='win32')return availableFontFamilies((await systemFontCatalog()).map(font=>font.family));
 return new Promise(resolve=>execFile('powershell.exe',['-NoProfile','-NonInteractive','-Command',"[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Drawing; (New-Object System.Drawing.Text.InstalledFontCollection).Families.Name | ConvertTo-Json -Compress"],{windowsHide:true,timeout:10000,maxBuffer:1024*1024},(err,out)=>{try{const data=JSON.parse(out);resolve(availableFontFamilies(Array.isArray(data)?data:typeof data==='string'?[data]:[]));}catch{resolve(known);}}));
}
const remoteMethods=new Set(['confirmHostKey','remoteList','terminalCwd','transfer','serverTransfer','cancelTransfer','pauseTransfers','pauseTransfer','setTransferRate','chmod','runFile']);
if(primaryInstance)app.whenReady().then(async()=>{
 app.setAboutPanelOptions({applicationName:'GooeShell'});
 configureApplicationMenu();
 void systemFontCatalog().catch(()=>{});
 app.setName('gooeshell');if(process.platform==='win32')app.setAppUserModelId('com.gooesman.gooeshell');store=new Store(app.getPath('userData'));
 commands=new CommandStore(app.getPath('userData'));
 const credentialCipher:CredentialCipher={
  // Linux's synchronous API exposes the selected backend, so reject its plaintext fallback.
  available:async()=>process.platform==='linux'?safeStorage.isEncryptionAvailable()&&['gnome_libsecret','kwallet','kwallet5','kwallet6'].includes(safeStorage.getSelectedStorageBackend()):safeStorage.isAsyncEncryptionAvailable(),
  encrypt:async text=>process.platform==='linux'?safeStorage.encryptString(text):safeStorage.encryptStringAsync(text),
  decrypt:async bytes=>process.platform==='linux'?safeStorage.decryptString(bytes):(await safeStorage.decryptStringAsync(bytes)).result,
 };
 credentials=new CredentialStore(app.getPath('userData'),credentialCipher);
 identities=new IdentityStore(app.getPath('userData'),credentialCipher);
 localKeys=new LocalKeyStore(path.join(app.getPath('userData'),'keys'));
 const sendEvent=(event:AppEvent)=>{if(win&&!win.isDestroyed())win.webContents.send('gooeshell:event',event);};
 externalEditor=new ExternalEditorService(path.join(app.getPath('userData'),'external-editor'),{read:(sessionId,path)=>remote('readTextFile',{sessionId,path}),write:request=>remote('writeTextFile',request),launch:async file=>launchExternalEditor(externalEditorForFile(await store.settings(),file),file,value=>shell.openPath(value)),changed:edits=>sendEvent({type:'externalEdits',edits})});
 await externalEditor.load();
 const sftpResults=new Map<string,boolean>();
 const windowsUpdate=process.platform==='win32'&&app.isPackaged;
 const installation=path.dirname(process.execPath),userData=app.getPath('userData'),version=app.getVersion();
 let maintenance=windowsUpdate?'正在检查更新记录…':undefined,updateStatus='本次启动后尚未检查';
 const trackClosed=(id:string)=>{externalEditor.disconnected(id);sessionProfiles.delete(id);sftpResults.delete(id);sessionLoginPasswords.delete(id);bridgeSessions.delete(id);closedSessions.add(id);if(closedSessions.size>1000)closedSessions.delete(closedSessions.values().next().value!);};
 localPty=new LocalPtyService(event=>{if(event.type==='sessionClosed')trackClosed(event.sessionId);sendEvent(event);});
 const hostQuestions=new Set<string>();
 let restarts:number[]=[];
 const startWorker=()=>{
  const current=new Worker(path.join(__dirname,'worker.js'),{workerData:{knownHostsFile:path.join(app.getPath('userData'),'known-hosts.json')}});
  worker=current;workerAvailable=true;let failed=false;
  const handleFailure=(error:Error)=>{
   if(failed||shuttingDown||worker!==current)return;failed=true;workerAvailable=false;
   for(const value of pending.values())value.reject(error);pending.clear();
   for(const requestId of hostQuestions)sendEvent({type:'hostKeyCancelled',requestId});hostQuestions.clear();
   for(const id of [...sessionProfiles.keys()]){trackClosed(id);sendEvent({type:'sessionClosed',sessionId:id,message:'连接服务意外停止，请重新连接。'});}
   restarts=restarts.filter(time=>Date.now()-time<60000);
   if(restarts.length<3){restarts.push(Date.now());try{startWorker();sendEvent({type:'notice',message:'连接服务已恢复，请在断开的终端中重新连接。'});}catch{sendEvent({type:'notice',message:'连接服务无法恢复，请重新启动应用。'});}}
   else sendEvent({type:'notice',message:'连接服务多次意外停止，请重新启动应用。'});
  };
  current.on('message',message=>{if(worker!==current||failed)return;if(message.event){if(message.event.type==='sessionClosed')trackClosed(message.event.sessionId);if(message.event.type==='hostKey')hostQuestions.add(message.event.requestId);if(message.event.type==='hostKeyCancelled')hostQuestions.delete(message.event.requestId);sendEvent(message.event as AppEvent);return;}const waiting=pending.get(message.id);if(waiting){pending.delete(message.id);message.error?waiting.reject(new Error(message.error)):waiting.resolve(message.value);}});
  current.on('error',handleFailure);current.on('exit',code=>handleFailure(new Error('连接服务已退出（'+code+'）')));
 };
 startWorker();
 const windowIcon=app.isPackaged?path.join(process.resourcesPath,'icon.png'):path.join(app.getAppPath(),'assets','icon.png');
 const initialTheme=(await store.settings()).theme;
 win=new BrowserWindow({icon:windowIcon,width:1460,height:940,minWidth:960,minHeight:640,frame:false,backgroundColor:initialTheme==='light'?'#ffffff':'#0b0b0b',show:false,title:'GooeShell',webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,spellcheck:false}});
 let checkingExternalClose=false,externalCloseApproved=false;
 function cancelPendingUpdate(){
  const plan=pendingUpdate;pendingUpdate=undefined;
  if(plan)updateCleanup=updateCleanup.then(()=>discardWindowsUpdate(plan)).catch(error=>sendEvent({type:'notice',message:'取消更新后无法清理本次临时文件：'+String(error)}));
 }
 win.on('close',event=>{
  if(checkingExternalClose||(updatePreparing&&!pendingUpdate)){event.preventDefault();return;}
  if(externalCloseApproved){externalCloseApproved=false;return;}
  discardEditorApproved=false;
  if(editorState.dirty||editorState.busy){if(!confirmEditorClose()){cancelPendingUpdate();event.preventDefault();return;}discardEditorApproved=true;}
  event.preventDefault();checkingExternalClose=true;
  void confirmExternalEditorExit(externalEditor,options=>dialog.showMessageBoxSync(win,options),()=>sendEvent({type:'showExternalEdits'})).then(approved=>{
   checkingExternalClose=false;
   if(approved&&!win.isDestroyed()){externalCloseApproved=true;win.close();}else{discardEditorApproved=false;cancelPendingUpdate();}
  }).catch(()=>{checkingExternalClose=false;discardEditorApproved=false;cancelPendingUpdate();if(!win.isDestroyed())dialog.showMessageBoxSync(win,{type:'error',message:'检查外部文件状态失败，请在底部“外部编辑”中查看文件后重试。'});});
 });
 win.webContents.on('will-prevent-unload',event=>{if(discardEditorApproved||confirmEditorClose()){discardEditorApproved=false;event.preventDefault();}else cancelPendingUpdate();});
 win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
 win.webContents.on('will-navigate',(event,url)=>{if(url!==win.webContents.getURL())event.preventDefault();});
 session.defaultSession.setPermissionRequestHandler((_wc,_permission,callback)=>callback(false));
 const trusted=(event:Electron.IpcMainEvent|Electron.IpcMainInvokeEvent)=>event.sender===win.webContents&&event.senderFrame===win.webContents.mainFrame;
 const invoke=async(method:string,args:unknown[])=>{
  const request:any=args[0];
  if(localPty.has(request?.sessionId)&&(remoteMethods.has(method)||method==='sendSudoPassword'||request.side==='remote'&&['readFile','readTextFile','writeFile','writeTextFile','mkdir','createFile','removeFile','rename'].includes(method)))throw new Error('本地终端不支持 SSH、远程目录或 sudo 密码操作');
  if(method==='transfer'||method==='serverTransfer')return remote(method,request,'manual');
  if(method==='remoteList'&&!request.elevated){
   try{const result=await remote(method,...args);if(sessionProfiles.has(request.sessionId))sftpResults.set(request.sessionId,true);return result;}
   catch(error){if(sessionProfiles.has(request.sessionId))sftpResults.set(request.sessionId,false);throw error;}
  }
  if(remoteMethods.has(method)){const result=await remote(method,...args);if(method==='confirmHostKey')hostQuestions.delete(args[0] as string);return result;}
  const value:any=args[0];
  switch(method){
   case 'maintenanceStatus':{
    const listed=[...sftpResults.values()].filter(Boolean).length;
    const status={version,mcp:!!mcpBridge?.status().enabled,codex:mcpBridge?.lastCodex,ssh:sessionProfiles.size,
     sftp:{listed,failed:sftpResults.size-listed},update:updateDownload?'下载中':updatePreparing||pendingUpdate?'正在准备安装':downloadedUpdate?'更新包已校验':updateStatus,maintenance};
    if(!windowsUpdate)return status;
    try{return{...status,...await inspectInstallation(installation,userData,version)};}
    catch{return{...status,maintenance:'无法验证上一版或更新记录，已保留相关文件。'};}
   }
   case 'checkUpdate':{
    latestUpdate=undefined;downloadedUpdate=undefined;
    if(!['win32','darwin','linux'].includes(process.platform))throw new Error('当前平台尚不支持更新检查');
    updateStatus='正在检查';
    try{
     latestUpdate=await checkForUpdate(app.getVersion(),process.platform as UpdatePlatform,process.arch);
     updateStatus=latestUpdate.newer?'发现正式版 '+latestUpdate.version:'未发现更高版本';
     return latestUpdate;
    }catch(error){updateStatus='上次检查失败';throw error;}
   }
   case 'downloadUpdate':{
    const asset=latestUpdate?.newer&&latestUpdate.assets.find(item=>item.name===value);
    if(!asset)throw new Error('请先检查并选择可用的新版本');
    if(updateDownload)throw new Error('已有更新下载正在进行');
    const controller=new AbortController();updateDownload=controller;
    try{const result=await dialog.showSaveDialog(win,{title:'保存已校验的更新包',defaultPath:path.join(app.getPath('downloads'),asset.name)});
     if(result.canceled||!result.filePath)return null;
     let lastProgress=0;
     await downloadUpdate(asset,result.filePath,controller.signal,(received,total)=>{const now=Date.now();if(received===total||now-lastProgress>=150){lastProgress=now;sendEvent({type:'updateProgress',received,total});}});downloadedUpdate={file:result.filePath,asset};return{file:result.filePath,canInstall:app.isPackaged&&process.platform==='win32'&&asset.name.endsWith('-win-x64.zip')};}
    finally{if(updateDownload===controller)updateDownload=undefined;}
   }
   case 'cancelUpdate':updateDownload?.abort();return;
   case 'rollbackUpdate':
   case 'installUpdate':{
    const rollback=method==='rollbackUpdate';
    const download=downloadedUpdate;
    if(!windowsUpdate||!rollback&&!download?.asset.name.endsWith('-win-x64.zip'))throw new Error('此版本需要手动安装更新包');
    if(pendingUpdate||updatePreparing)throw new Error('更新已在准备中');
    updatePreparing=true;
    try{
     const previous=rollback?(await inspectInstallation(installation,userData,version)).previous:undefined;
     if(rollback&&!previous)throw new Error('没有可验证的上一正式版');
     const answer=await dialog.showMessageBox(win,{type:'question',title:rollback?'回退版本':'安装更新',message:rollback?'退出 GooeShell 并从 '+version+' 回退至 '+previous+'？':'退出 GooeShell 并安装更新？',
      detail:'当前连接会断开，未保存的文件仍会按退出流程确认。'+(rollback?'先校验当前目录和候选版本的文件，校验失败会停止回退。保留当前程序目录和用户配置。旧版可能无法识别新版设置，建议先导出配置。':'程序会保留旧版本目录。'),
      buttons:['取消',rollback?'退出并回退':'退出并更新'],defaultId:0,cancelId:0,noLink:true});
     if(answer.response!==1)return false;
     const plan=previous?await prepareWindowsRollback(installation,userData,version,previous):await prepareWindowsUpdate(download!.file,download!.asset,process.execPath,userData,version);
     if(plan.unregistered){
      let proceed=false;
      try{
       const choice=await dialog.showMessageBox(win,{type:'warning',title:'无法登记回退版本',message:'本次更新后将无法在应用内回退。',detail:'下载包已校验。继续更新会保留旧程序目录，需手动恢复。',buttons:['取消','仍然更新'],defaultId:0,cancelId:0,noLink:true});
       proceed=choice.response===1;
      }finally{if(!proceed)await discardWindowsUpdate(plan);}
      if(!proceed)return false;
     }
     pendingUpdate=plan;
     win.close();return true;
    }finally{updatePreparing=false;}
   }
   case 'backupContents':return backupCatalog(await readPortableConfig(store,identities,commands),true);
   case 'exportConfig':{
    if(!value||typeof value.passphrase!=='string'||!value.selection)throw new Error('备份选项无效');
    validateBackupPassword(value.passphrase);
    const chooseFile=()=>dialog.showSaveDialog(win,{title:value.selection.privateKeys?'导出包含 SSH 私钥的加密备份':'导出加密配置备份',defaultPath:path.join(app.getPath('documents'),'GooeShell-backup.gsbak'),filters:[{name:'GooeShell 配置备份',extensions:['gsbak']}]});
    const needsInput=new Set<string>(), warnings=new Set<string>();
    const data=await identityMutation(()=>collectPortableConfig(store,identities,credentials,commands,value.selection,(label,protection)=>{
      if(protection==='unprotected')warnings.add(label+'的私钥已备份。这把私钥没有口令，换电脑后可以直接用它登录。GooeShell 以前为此项记住的密码未备份。');
      else if(protection==='encrypted')warnings.add(label+'的私钥已备份。GooeShell 以前为此项记住的密码未备份。');
      else needsInput.add(label);
    }));
    if(value.selection.secrets && value.selection.privateKeys){
      const missing=completeBackupKeyPassphrases(data,value.keyPassphrases);
      if(missing.length)return {missing};
    }
    const choice=await chooseFile();
    if(choice.canceled||!choice.filePath)return null;
    if(needsInput.size){
      const hasKeyLogin=data.connections.some(({profile})=>profile.auth==='key'||profile.jumpHost?.auth==='key');
      const keyDetail=data.privateKeys?'你选中的 SSH 私钥文件也会保存。':hasKeyLogin?'这次只保存私钥路径。换电脑时，请另行复制私钥文件。':'';
      const detail=[...needsInput].join('、')+' 原先记住的密码无法解密，不能写进备份。其他选中的内容仍会保存。'+keyDetail;
      const answer=await dialog.showMessageBox(win,{type:'warning',title:'有些密码无法备份',message:'要保存一份缺少这些密码的备份吗？',detail,buttons:['返回','不带这些密码，保存备份'],defaultId:0,cancelId:0,noLink:true});
      if(answer.response!==1)return null;
    }
    const encrypted=await encryptBackup(data,value.passphrase);const temporary=path.join(path.dirname(choice.filePath),'.gooeshell-backup-'+randomUUID()+'.tmp');
    try{await fs.writeFile(temporary,encrypted,{flag:'wx',mode:0o600});try{await fs.link(temporary,choice.filePath);}catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')throw new Error('目标备份已存在，请选择其他文件名');throw error;}return {file:choice.filePath,omitted:[...needsInput],warnings:[...warnings]};}
    finally{await fs.unlink(temporary).catch(()=>{});}
   }
   case 'chooseConfig':{
    clearBackupPreview();
    const choice=await dialog.showOpenDialog(win,{title:'选择 GooeShell 配置备份',properties:['openFile'],filters:[{name:'GooeShell 配置备份',extensions:['gsbak']}]});
    if(choice.canceled||!choice.filePaths[0])return false;selectedBackup=choice.filePaths[0];return true;
   }
   case 'discardConfigPreview':clearBackupPreview();return;
   case 'previewConfig':{
    backupPreview=undefined;if(backupTimer)clearTimeout(backupTimer);backupTimer=undefined;if(!selectedBackup||typeof value!=='string')throw new Error('请先选择备份并输入密码');
    const file=await fs.open(selectedBackup,'r');let text:string;
    try{const stat=await file.stat();if(!stat.isFile()||stat.size>45*1024*1024)throw new Error('备份必须是小于 45 MiB 的普通文件');const data=Buffer.alloc(stat.size+1);let offset=0;while(offset<data.length){const {bytesRead}=await file.read(data,offset,data.length-offset,offset);if(!bytesRead)break;offset+=bytesRead;}if(offset!==stat.size)throw new Error('备份读取期间发生变化，请重新选择');text=data.subarray(0,offset).toString('utf8');}finally{await file.close();}
    backupPreview=validatePortableConfig(await decryptBackup(text,value));
    backupTimer=setTimeout(clearBackupPreview,5*60_000);backupTimer.unref();
    return backupCatalog(backupPreview);
   }
   case 'importConfig':{
    if(!value||!backupPreview)throw new Error('请先验证备份');
    const backup=backupPreview;clearBackupPreview();
    return identityMutation(()=>importPortableConfig(backup,store,identities,credentials,commands,value,localKeys));
   }
   case 'mcpStatus':return{...await mcpBridge!.refreshStatus(),cliPath:app.isPackaged?path.join(process.resourcesPath,'cli',process.platform==='win32'?'gooeshell-cli.cmd':'gooeshell-cli'):undefined};
   case 'setMcpEnabled':return{...await mcpBridge!.setEnabled(value),cliPath:app.isPackaged?path.join(process.resourcesPath,'cli',process.platform==='win32'?'gooeshell-cli.cmd':'gooeshell-cli'):undefined};
   case 'listLocalShells':return localPty.listLocalShells();
   case 'createLocalSession':return localPty.createLocalSession(value);
   case 'disconnect':if(localPty.has(value)){localPty.disconnect(value);return;}return remote('disconnect',value);
   case 'initial':return{profiles:await resolveIdentityMetadata(identities,await store.profiles()),connections:await resolveIdentityMetadata(identities,await store.connections()),groups:await store.groups(),settings:await store.settings(),connectionHistory:await resolvedHistory(),hostKeyPreferences:await store.hostKeyPreferences(),localHome:os.homedir(),version:app.getVersion()};
   case 'connections':return{profiles:await resolveIdentityMetadata(identities,await store.profiles()),connections:await resolveIdentityMetadata(identities,await store.connections()),history:await resolvedHistory(),groups:await store.groups()};
   case 'listLoginIdentities':return identities.list(await store.connections());
   case 'saveLoginIdentity':return identityMutation(async()=>identities.save(value,await store.connections()));
   case 'deleteLoginIdentity':return identityMutation(async()=>identities.delete(value,await store.connections()));
   case 'prepareSshKey':return localKeys.prepare(value);
   case 'generateSshKey':return localKeys.generate(value);
   case 'cancelSshKeyPush':{const attempt=keyAttempts.get(value);if(attempt){attempt.cancelled=true;if(attempt.started)await remote('cancelSshKeyPush',value);}return;}
   case 'pushSshKey':{
    if(!value||typeof value.attemptId!=='string'||!value.attemptId||value.attemptId.length>255)throw new Error('密钥推送请求编号无效');
    if(keyAttempts.has(value.attemptId))throw new Error('此密钥正在推送，请稍候');
    const attempt={cancelled:false,started:false,profileId:value.profile?.id};keyAttempts.set(value.attemptId,attempt);
    try{
     const authentication=await prepareAuthentication(value.profile,value.credentials);
     const {profile,password,passphrase,jumpPassword,jumpPassphrase}=authentication;
     attempt.profileId=profile.id;
     const key=localKeys.resolve(value.keyId),preferences=await store.hostKeyPreferences();
     const wasKnown=(await store.connections()).some(candidate=>candidate.id===profile.id);
     const skipped=(candidate:{host:string;port:number})=>preferences.some(preference=>preference.host===candidate.host.toLowerCase()&&preference.port===candidate.port&&preference.skipVerification);
     if(attempt.cancelled)throw new Error('CONNECTION_CANCELLED: 已取消密钥推送');
     attempt.started=true;
     const result=await remote('pushSshKey',{profile,password,passphrase,jumpPassword,jumpPassphrase,key,attemptId:value.attemptId,skipHostKeyVerification:skipped(profile),skipJumpHostKeyVerification:profile.jumpHost?skipped(profile.jumpHost):false});
     if(attempt.cancelled||shuttingDown)throw new Error('CONNECTION_CANCELLED: 已取消密钥推送');
     if(result.verified&&key.privateKeyPath){
      for(const [id,item] of verifiedKeys)if(item.expires<=Date.now())verifiedKeys.delete(id);
      if(verifiedKeys.size>=100)verifiedKeys.delete(verifiedKeys.keys().next().value!);
      const verificationId=randomUUID();verifiedKeys.set(verificationId,{profile,keyId:value.keyId,expires:Date.now()+10*60_000,wasKnown,identityVersion:authentication.target?.version,jumpIdentityVersion:authentication.jump?.version});
      return{...result,verificationId};
     }
     return result;
    }finally{if(keyAttempts.get(value.attemptId)===attempt)keyAttempts.delete(value.attemptId);}
   }
   case 'applyVerifiedSshKey':return identityMutation(async()=>{
    const verified=verifiedKeys.get(value?.verificationId);
    if(!verified||verified.expires<=Date.now())throw new Error('SSH_KEY_VERIFICATION_EXPIRED: 密钥验证已过期，请重新推送并验证。');
    const key=localKeys.resolve(verified.keyId);if(!key.privateKeyPath)throw new Error('没有可用于登录的本机私钥');
    const checkedKey=await localKeys.prepare({path:key.privateKeyPath,passphrase:key.passphrase});
    if(!checkedKey.privateKeyPath||checkedKey.publicKey!==key.publicKey)throw new Error('SSH_KEY_CHANGED: 私钥文件已变化，请重新推送并验证。');
    const saved=(await store.connections()).find(candidate=>candidate.id===verified.profile.id);
    if((verified.wasKnown&&!saved)||(saved&&connectionConfigurationIdentity(saved)!==connectionConfigurationIdentity(verified.profile)))throw new Error('CONNECTION_IDENTITY_CHANGED: 此连接已修改或删除，请重新验证密钥。');
    const current=await resolveLoginIdentities(identities,saved??verified.profile,{targetPassword:false,jumpPassword:false});
    if(connectionIdentity(current.profile)!==connectionIdentity(verified.profile)||current.target?.version!==verified.identityVersion||current.jump?.version!==verified.jumpIdentityVersion)throw new Error('CONNECTION_IDENTITY_CHANGED: 登录身份已修改，请重新验证密钥。');
    const previous=await credentials.get(verified.profile);
    const profile:HostProfile={...current.profile,loginIdentityId:undefined,auth:'key',privateKeyPath:key.privateKeyPath};
    const update:CredentialUpdate={remember:previous.remember==='never'&&key.passphrase?'session':previous.remember,sudoUsesLogin:previous.sudoUsesLogin,password:'',passphrase:key.passphrase??'',sudoPassword:previous.sudoPassword??''};
    if(previous.sudoUsesLogin){
     const login=verified.profile.loginIdentityId?(await identities.snapshot(verified.profile.loginIdentityId)).password:previous.password;
     if(login){update.sudoUsesLogin=false;update.sudoPassword=login;if(update.remember==='never')update.remember='session';}
    }
    await credentials.prepare(profile,update);
    const favorite=(await store.profiles()).some(candidate=>candidate.id===profile.id);
    const result=await store.saveConnection(profile,favorite);
    verifiedKeys.delete(value.verificationId);
    try{await credentials.save(result,update);}catch{throw new Error('连接已切换为私钥，但私钥口令未能保存。请在连接属性中重新设置。');}
    return result;
   });
   case 'commandLibrary':return commands.library();
   case 'saveCommandGroup':return commands.saveGroup(value);
   case 'deleteCommandGroup':return commands.deleteGroup(value);
   case 'saveCommand':return commands.saveCommand(value);
   case 'deleteCommand':return commands.deleteCommand(value);
   case 'sendCommand':{
    if(!value||typeof value.sessionId!=='string')throw new Error('命令发送请求无效');
    if(localPty.has(value.sessionId)){
     if(value.expectedConnectionId)throw new Error('此命令属于 SSH 连接，请在对应的 SSH 终端中使用');
     const command=await commands.commandForSend({...value,allowOtherConnection:false},'local:'+value.sessionId);
     return localPty.terminalCommandInput(value.sessionId,command.command,value.mode,value.bracketedPaste);
    }
    const profile=sessionProfiles.get(value.sessionId);if(!profile)throw new Error('此 SSH 会话已断开，请先连接服务器');
    const effectiveConnectionId=async()=>{
     const saved=(await resolveIdentityMetadata(identities,await store.connections())).find(candidate=>candidate.id===profile.id);
     return saved&&connectionIdentity(saved)!==connectionIdentity(profile)?'live:'+value.sessionId:profile.id;
    };
    const command=await commands.commandForSend(value,await effectiveConnectionId());
    // A saved connection can be retargeted while its previous device is still
    // connected. Its commands now require the same explicit borrowing as any
    // other connection, even though the saved record retained its ID.
    if(value.expectedConnectionId&&value.expectedConnectionId!==await effectiveConnectionId()&&!value.allowOtherConnection)throw new Error('此命令属于其他连接，请确认目标终端后再借用');
    if(sessionProfiles.get(value.sessionId)!==profile)throw new Error('此 SSH 会话已断开，请先连接服务器');
    return remote('terminalCommandInput',value.sessionId,command.command,value.mode,value.bracketedPaste);
   }
   case 'saveConnection':return identityMutation(async()=>{
    const profile=(await resolveLoginIdentities(identities,await store.resolveConnection(cleanProfile(value.profile)),{targetPassword:false,jumpPassword:false})).profile;
    const update=connectionCredentialUpdate(profile,value.credentials);
    const jump=profile.jumpHost&&jumpCredentialProfile(profile.jumpHost),jumpCredentials=jump&&connectionCredentialUpdate(jump,jumpUpdate(profile,value.credentials));
    if(profile.jumpHost)await assertJumpIdentity(profile.jumpHost);
    if(update)await credentials.prepare(profile,update);
    if(jump&&jumpCredentials)await credentials.prepare(jump,jumpCredentials);
    const saved=await store.saveConnection(profile,value.favorite===true);
    try{
     if(update)await credentials.save(saved,update);else await credentials.invalidate(saved);
     if(jump&&jumpCredentials)await credentials.save(jump,jumpCredentials);
    }
    catch(error){throw new Error('连接属性已保存，但密码设置未能保存：'+(error instanceof Error?error.message:'请检查系统加密存储后重试。'));}
    return saved;
   });
   case 'saveProfile':return identityMutation(async()=>{const profile=(await resolveLoginIdentities(identities,cleanProfile(value),{targetPassword:false,jumpPassword:false})).profile;await store.saveProfile(profile);await credentials.invalidate(profile);});
   case 'deleteProfile':return store.deleteProfile(value);
   case 'deleteConnection':return identityMutation(async()=>{
    for(const [id,attempt] of connectAttempts)if(attempt.profileId===value){attempt.cancelled=true;if(attempt.started)await remote('cancelConnect',id);}
    for(const [id,attempt] of keyAttempts)if(attempt.profileId===value){attempt.cancelled=true;if(attempt.started)await remote('cancelSshKeyPush',id);}
    for(const [id,verified] of verifiedKeys)if(verified.profile.id===value)verifiedKeys.delete(id);
    await credentials.forget(value);return store.deleteConnection(value);
   });
   case 'deleteHistory':return store.deleteHistory(value);
   case 'saveGroup':return store.saveGroup(value);
   case 'deleteGroup':return store.deleteGroup(value);
   case 'moveConnections':return store.moveConnections(value);
   case 'moveConnectionGroup':return store.moveConnectionGroup(value);
   case 'credentialStatus':return connectionCredentialStatus(value);
   case 'saveCredentials':return identityMutation(async()=>{
    const profile=(await resolveLoginIdentities(identities,await store.resolveConnection(cleanProfile(value.profile)),{targetPassword:false,jumpPassword:false})).profile;const saved=(await store.connections()).find(candidate=>candidate.id===profile.id);
    if(saved&&connectionConfigurationIdentity(saved)!==connectionConfigurationIdentity(profile))throw new Error('CONNECTION_IDENTITY_CHANGED: 此连接的地址或身份已变更，请重新打开连接属性后设置密码。');
    const update=connectionCredentialUpdate(profile,value.credentials)!;
    const jump=profile.jumpHost&&jumpCredentialProfile(profile.jumpHost),jumpCredentials=jump&&connectionCredentialUpdate(jump,jumpUpdate(profile,value.credentials));
    if(profile.jumpHost)await assertJumpIdentity(profile.jumpHost);
    await credentials.prepare(profile,update);
    if(jump&&jumpCredentials)await credentials.prepare(jump,jumpCredentials);
    await credentials.save(profile,update);
    if(jump&&jumpCredentials)await credentials.save(jump,jumpCredentials);
    return connectionCredentialStatus(profile);
   });
   case 'forgetCredentials':return credentials.forget(value);
   case 'forgetJumpCredentials':return credentials.forget(jumpCredentialProfile(cleanJumpProfile(value)).id);
   case 'sendSudoPassword':{
    if(!value||typeof value.sessionId!=='string'||typeof value.submit!=='boolean')throw new Error('密码输入请求无效');
    const profile=sessionProfiles.get(value.sessionId);if(!profile)throw new Error('此 SSH 会话已断开，请先连接服务器');
    const saved=await credentials.get(profile);const password=saved.sudoUsesLogin?(profile.loginIdentityId?sessionLoginPasswords.get(value.sessionId):saved.password):saved.sudoPassword;
    if(!password)throw new Error('SUDO_PASSWORD_REQUIRED: 此连接尚未记住 sudo 密码，请在连接属性中设置。');
    if(/[\x00-\x1f\x7f]/.test(password))throw new Error('密码包含终端控制字符，无法使用快捷输入。');
    if(sessionProfiles.get(value.sessionId)!==profile)throw new Error('此 SSH 会话已断开，请先连接服务器');
    return remote('terminalSecretInput',value.sessionId,password+(value.submit?'\r':''));
   }
   case 'cancelConnect':{const attempt=connectAttempts.get(value);if(attempt){attempt.cancelled=true;if(attempt.started)await remote('cancelConnect',value);}return;}
   case 'connectionHistory':return resolvedHistory();
   case 'clearConnectionHistory':return store.clearHistory();
   case 'setHostKeyPreference':return store.setHostKeyPreference(value);
   case 'saveSettings':return store.saveSettings(value);
   case 'connect':{
    const startedAt=credentials.connectClock();
    const suppliedProfile=cleanProfile(value?.profile);
    const attemptId=value?.attemptId??randomUUID();
    if(typeof attemptId!=='string'||!attemptId||attemptId.length>255)throw new Error('连接请求编号无效');
    if(attemptId&&connectAttempts.has(attemptId))throw new Error('此连接正在建立，请稍候');
    const attempt={cancelled:false,started:false,profileId:suppliedProfile.id};if(attemptId)connectAttempts.set(attemptId,attempt);
    try{
     let profile=await store.resolveConnection(suppliedProfile);
     const catalog=await store.connections();const savedProfile=catalog.find(candidate=>candidate.id===profile.id);
     // A still-open old tab must not reuse a saved ID that now points at another device.
     if(savedProfile&&connectionConfigurationIdentity(savedProfile)!==connectionConfigurationIdentity(profile))profile=await store.resolveConnection({...profile,id:randomUUID(),groupId:undefined});
     attempt.profileId=profile.id;
     const profileWasKnown=catalog.some(candidate=>candidate.id===profile.id);
     if(attempt.cancelled)throw new Error('CONNECTION_CANCELLED: 已取消连接');
     const normalized=(await resolveLoginIdentities(identities,profile,{targetPassword:false,jumpPassword:false})).profile;
     if(value.credentials?.remember==='never')await credentials.save(normalized,connectionCredentialUpdate(normalized,value.credentials)!);
     const normalizedJump=normalized.jumpHost&&jumpCredentialProfile(normalized.jumpHost),normalizedJumpUpdate=jumpUpdate(normalized,value.credentials);
     if(normalizedJump&&normalizedJumpUpdate?.remember==='never')await credentials.save(normalizedJump,connectionCredentialUpdate(normalizedJump,normalizedJumpUpdate)!);
     const authentication=await prepareAuthentication(profile,value.credentials,{password:value.password,passphrase:value.passphrase});
     profile=authentication.profile;
     attempt.profileId=profile.id;
     const {jumpProfile:jump,hopUpdate:jumpCredentials,targetUpdate,preparedCredentials,preparedJump,password,passphrase,jumpPassword,jumpPassphrase}=authentication;
     if(attempt.cancelled)throw new Error('CONNECTION_CANCELLED: 已取消连接');
     const preferences=await store.hostKeyPreferences();
     const bridgeHostKeyDecision=value.bridgeOnly===true&&['once','save'].includes(value.bridgeHostKeyDecision)?value.bridgeHostKeyDecision:undefined;
     const skipHostKeyVerification=!bridgeHostKeyDecision&&preferences.some(preference=>preference.host===profile.host.toLowerCase()&&preference.port===profile.port&&preference.skipVerification);
     const skipJumpHostKeyVerification=!bridgeHostKeyDecision&&!!jump&&preferences.some(preference=>preference.host===jump.host.toLowerCase()&&preference.port===jump.port&&preference.skipVerification);
     const effectiveProfile={...profile,...(skipHostKeyVerification?{rememberHost:false}:{}),...(profile.jumpHost&&skipJumpHostKeyVerification?{jumpHost:{...profile.jumpHost,rememberHost:false}}:{})};
     if(attempt.cancelled)throw new Error('CONNECTION_CANCELLED: 已取消连接');
     attempt.started=true;
     const connected=await remote('connect',{profile:effectiveProfile,password,passphrase,skipHostKeyVerification,attemptId,jumpPassword,jumpPassphrase,skipJumpHostKeyVerification,bridgeOnly:value.bridgeOnly===true,autoReconnect:value.autoReconnect===true,bridgeHostKeyDecision});
     if(attempt.cancelled){await remote('disconnect',connected.id);throw new Error('CONNECTION_CANCELLED: 已取消连接');}
     if(closedSessions.has(connected.id))throw new Error('服务器在连接完成前关闭了终端，请重新连接。');
     sessionProfiles.set(connected.id,profile);
     if(profile.loginIdentityId&&password)sessionLoginPasswords.set(connected.id,password);
     if(value.credentials){
      try{
       await identityMutation(async()=>{
       const latest=(await store.connections()).find(candidate=>candidate.id===profile.id);
       if((!profileWasKnown&&!latest)||(latest&&connectionConfigurationIdentity(latest)===connectionConfigurationIdentity(profile))){
        const canCommit=()=>!attempt.cancelled&&!shuttingDown&&!closedSessions.has(connected.id);
        if(targetUpdate){const committedUpdate=connectionCredentialUpdate(profile,{...targetUpdate,password,passphrase})!;await credentials.saveIfUnchanged(profile,committedUpdate,preparedCredentials.revision,canCommit,startedAt);}
        if(authentication.target&&value.credentials.updateSharedIdentity===true)await identities.updatePasswordIfUnchanged(authentication.target,password,canCommit);
        if(jump&&jumpCredentials&&preparedJump){
         await assertJumpIdentity(profile.jumpHost!);
         await credentials.saveIfUnchanged(jump,connectionCredentialUpdate(jump,{...jumpCredentials,password:jumpPassword,passphrase:jumpPassphrase})!,preparedJump.revision,canCommit,startedAt);
         if(authentication.jump&&value.credentials.jump?.updateSharedIdentity===true)await identities.updatePasswordIfUnchanged(authentication.jump,jumpPassword,canCommit);
        }
       }
       });
      }
      catch{if(win&&!win.isDestroyed())win.webContents.send('gooeshell:event',{type:'notice',message:'服务器已连接，但密码保存失败。请在连接属性中检查密码保存设置。'});}
     }
     if(attempt.cancelled){await remote('disconnect',connected.id);throw new Error('CONNECTION_CANCELLED: 已取消连接');}
     try{await identityMutation(async()=>{const current=(await resolveLoginIdentities(identities,profile,{targetPassword:false,jumpPassword:false})).profile;await store.recordConnection(current,true,profileWasKnown);});}
     catch{if(win&&!win.isDestroyed())win.webContents.send('gooeshell:event',{type:'notice',message:'服务器已连接，但连接历史未能保存。'});}
     if(attempt.cancelled){await remote('disconnect',connected.id);throw new Error('CONNECTION_CANCELLED: 已取消连接');}
     if(closedSessions.has(connected.id))throw new Error('服务器在连接完成前关闭了终端，请重新连接。');
     return{...connected,profile};
    }finally{if(attemptId&&connectAttempts.get(attemptId)===attempt)connectAttempts.delete(attemptId);}
   }
   case 'localList':return localList(value||os.homedir());
   case 'chooseFiles':{const result=await dialog.showOpenDialog(win,{title:value?.title,defaultPath:typeof value?.defaultPath==='string'?value.defaultPath:undefined,properties:value?.directory?['openDirectory']:value?.multiple?['openFile','multiSelections']:['openFile']});return result.canceled?[]:result.filePaths;}
   case 'showInFolder':shell.showItemInFolder(localPath(value));return;
   case 'readFile':return value.side==='local'?readLocalText(value.path):remote('readFile',value);
   case 'readTextFile':return value.side==='local'?readLocalTextFile(value):remote('readTextFile',value);
   case 'writeTextFile':return value.side==='local'?writeLocalTextFile(value):remote('writeTextFile',value);
   case 'externalEdits':return externalEditor.list();
   case 'openExternalEditor':{
    if(!value||!['local','remote'].includes(value.side))throw new Error('文件位置无效');
    const editor=externalEditorForFile(await store.settings(),value.path);
    if(value.side==='remote'){
     // Validate the association before downloading or creating a draft.
     externalEditorCommand(editor,path.resolve(path.posix.basename(value.path)));
     return externalEditor.open(externalHost(value.sessionId),value.path);
    }
    const file=localPath(value.path);externalEditorCommand(editor,file);
    const text=await readLocalTextFile({path:file});if(text.truncated)throw new Error('外部文本编辑最多支持 2 MiB');
    await launchExternalEditor(editor,file,value=>shell.openPath(value));return null;
   }
   case 'compareExternalEdit':return externalEditor.compare(value,externalResumeHost(value));
   case 'externalEditAction':{
    if(!value||!['open','reveal','retry','finish','upload','reload'].includes(value.action))throw new Error('外部编辑操作无效');
    if(value.action==='reveal'){const edit=externalEditor.list().find(item=>item.id===value.id);if(!edit)throw new Error('外部编辑任务已结束');shell.showItemInFolder(edit.localPath);return;}
    return externalEditor.action(value,['open','finish'].includes(value.action)?undefined:externalResumeHost(value.id));
   }
   case 'saveTextCopy':{
    if(!value||typeof value.name!=='string'||typeof value.text!=='string')throw new Error('文件内容无效');
    const name=path.basename(value.name).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_')||'未命名.txt';
    const choice=await dialog.showSaveDialog(win,{title:'另存到本地',defaultPath:path.join(app.getPath('downloads'),name),properties:['showOverwriteConfirmation','createDirectory']});
    if(choice.canceled||!choice.filePath)return null;
    let expectedRevision='missing';
    try{expectedRevision=await readLocalTextRevision(choice.filePath);}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    await writeLocalTextFile({path:choice.filePath,text:value.text,encoding:value.encoding,bom:value.bom,expectedRevision});
    return choice.filePath;
   }
   case 'writeFile':{if(typeof value.text!=='string'||Buffer.byteLength(value.text)>2*1024*1024)throw new Error('编辑文件限2MB');if(value.side==='remote')return remote('writeFile',value);const p=localPath(value.path);const s=await fs.lstat(p);if(!s.isFile())throw new Error('只编辑普通文件');await fs.writeFile(p,value.text,'utf8');return;}
   case 'mkdir':return value.side==='local'?createLocalDirectory(value.path):remote('mkdir',value);
   case 'createFile':return value.side==='local'?createLocalFile(value.path):remote('createFile',value);
   case 'removeFile':return value.side==='local'?removeLocalFile(value.path,value.recursive):remote('removeFile',value);
   case 'rename':return value.side==='local'?renameLocalPath(value.path,value.destination):remote('rename',value);
   case 'fonts':return fonts();
   case 'fontCatalog':return systemFontCatalog();
   case 'readClipboard':return clipboard.readText();
   case 'writeClipboard':if(typeof value!=='string'||value.length>16*1024*1024)throw new Error('复制内容过大');clipboard.writeText(value);return;
   case 'backgroundData':{if(!value)return'';const p=localPath(value);const ext=path.extname(p).toLowerCase();const mime:Record<string,string>={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp'};if(!mime[ext])throw new Error('背景支持PNG/JPEG/WebP图片');if((await fs.stat(p)).size>12*1024*1024)throw new Error('请选择小于12MB的背景图片');return`data:${mime[ext]};base64,${(await fs.readFile(p)).toString('base64')}`;}
   case 'fullscreen':win.setFullScreen(!win.isFullScreen());return;
   default:throw new Error('不支持的操作');
  }
 };
 ipcMain.handle('gooeshell:call',async(event,method,args:unknown[])=>{
  if(!trusted(event)||!Array.isArray(args))throw new Error('调用来源无效');
  return invoke(method,args);
 });
 const bridgeDescription=(id:string,profile:HostProfile)=>({id,connectionId:profile.id,name:profile.name,host:profile.host,port:profile.port,username:profile.username,source:bridgeSessions.has(id)?'mcp':'terminal'});
 const descriptor=path.join(app.getPath('userData'),'mcp-bridge.json');
 mcpBridge=new McpBridge(app.getPath('userData'),{command:process.execPath,args:[path.join(__dirname,'mcp-stdio.js'),descriptor],env:{ELECTRON_RUN_AS_NODE:'1'}},async(name,args,signal)=>{
  signal.throwIfAborted();
  if(name==='list_connections'){
   const profiles=await resolveIdentityMetadata(identities,await store.connections());const library=await identities.list();
   return profiles.map(profile=>({connectionId:profile.id,name:profile.name,host:profile.host,port:profile.port,username:profile.username,auth:profile.auth,identityName:library.identities.find(identity=>identity.id===profile.loginIdentityId)?.name,hasJumpHost:!!profile.jumpHost}));
  }
  if(name==='list_sessions')return[...sessionProfiles].map(([id,profile])=>bridgeDescription(id,profile));
  if(name==='list_connection_options')return{groups:(await store.groups()).map(({id,name})=>({id,name})),identities:(await identities.metadata()).map(({id,name,username,hasPassword})=>({id,name,username,hasPassword}))};
  if(name==='create_connection')return identityMutation(async()=>{const result=await createBridgeConnection(store,identities,args,signal);if(result.created)sendEvent({type:'connectionsChanged'});return result;});
  if(name==='show_in_app'){
   const transfer=await remote('readTransfer',args.transferId);
   signal.throwIfAborted();
   sendEvent({type:'aiShow',view:args,transfer});
   return{requested:true,view:args};
  }
  if(name==='connect'){
   const stored=(await store.connections()).find(profile=>profile.id===args.connectionId);if(!stored)throw new Error('保存的连接不存在，请在 Gooeshell 中先保存连接');
   const profile=(await resolveIdentityMetadata(identities,[stored]))[0];
   const existing=[...sessionProfiles].find(([,live])=>live.id===profile.id&&connectionConfigurationIdentity(live)===connectionConfigurationIdentity(profile));
   if(existing&&args.hostKeyPolicy!=='save')return{...bridgeDescription(...existing),reused:true,...(args.autoReconnect?{recoveryArmed:false}:{})};
   const attemptId=randomUUID();const cancel=()=>{void invoke('cancelConnect',[attemptId]).catch(()=>{});};
   signal.addEventListener('abort',cancel,{once:true});
   try{
    const autoReconnect=args.autoReconnect===true&&!profile.jumpHost;
    signal.throwIfAborted();const connected=await invoke('connect',[{profile,attemptId,bridgeOnly:true,autoReconnect,bridgeHostKeyDecision:args.hostKeyPolicy}]);
    if(signal.aborted){await remote('disconnect',connected.id);signal.throwIfAborted();}
    bridgeSessions.add(connected.id);return{...bridgeDescription(connected.id,connected.profile),reused:false,...(args.autoReconnect?{recoveryArmed:autoReconnect}:{})};
   }finally{signal.removeEventListener('abort',cancel);}
  }
  if(name==='list_transfers'){
   const transfers:TransferInfo[]=await remote('listTransfers',{sessionId:args.sessionId});
   const ids = args.transferIds && new Set<string>(args.transferIds);
   const rows = transfers.filter(t => !ids || ids.has(t.id)).map(({id,sessionId,targetSessionId,direction,origin,sourceName,destinationName,name,state,done,total,paused,individuallyPaused,bytesPerSecond})=>
    ({transferId:id,sessionId,targetSessionId,direction,origin,sourceName,destinationName,name,state,done,total,paused,individuallyPaused,bytesPerSecond}));
   if (!ids) return rows;
   for (const row of rows) ids.delete(row.transferId);
   const count = (state: TransferInfo['state']) => rows.filter(t => t.state === state).length;
   const completed = count('completed'), failed = count('failed'), cancelled = count('cancelled');
   return {transfers:rows, missing:[...ids], completed, failed, cancelled, active:rows.length-completed-failed-cancelled,
    done:rows.reduce((sum,t)=>sum+t.done,0),
    total:ids.size || rows.some(t=>!t.total && t.state!=='completed') ? null : rows.reduce((sum,t)=>sum+t.total,0),
    bytesPerSecond:rows.reduce((sum,t)=>sum+(!t.paused && t.state==='transferring' ? t.bytesPerSecond || 0 : 0),0)};
  }
  if(name==='wait_transfer'){
   const requestId=randomUUID(),cancel=()=>{void remote('cancelBridgeExec',requestId).catch(()=>{});};
   signal.addEventListener('abort',cancel,{once:true});
   try{return await remote('waitTransfer',{...args,requestId});}
   finally{signal.removeEventListener('abort',cancel);}
  }
  if(name==='read_transfer')return remote('readTransfer',args.transferId);
  if(name==='pause_transfer')return remote('pauseTransfer',args.transferId,args.paused);
  if(name==='stop_transfer'){await remote('cancelTransfer',args.transferId);return{transferId:args.transferId,cancelRequested:true};}
  if(name==='transfer_file'){
   if(Array.isArray(args.source))return{transferIds:await remote('transferBatch',args)};
   return{transferId:await remote('transfer',args,'mcp')};
  }
  if(name==='transfer_between_servers')return{transferId:await remote('serverTransfer',args,'mcp')};
  const profile=sessionProfiles.get(args.sessionId);if(!profile)throw new Error('SSH 会话已断开，请先调用 connect');
  if(name==='read_remote_text'||name==='write_remote_text'||name==='edit_remote_text')return bridgeRemoteText(name,args,signal,remote,()=>sessionProfiles.get(args.sessionId)===profile);
  let password:string|undefined,credentialError:unknown;
  if(args.sudo||name==='stop_task'){try{const saved=await credentials.get(profile);password=saved.sudoUsesLogin?(profile.loginIdentityId?sessionLoginPasswords.get(args.sessionId):saved.password):saved.sudoPassword;}catch(error){if(name!=='stop_task')throw error;credentialError=error;}}
  signal.throwIfAborted();
  if(sessionProfiles.get(args.sessionId)!==profile)throw new Error('SSH 会话已断开，请重新连接');
  const requestId=randomUUID(),cancel=()=>{void remote('cancelBridgeExec',requestId).catch(()=>{});};
  signal.addEventListener('abort',cancel,{once:true});
  const method=({start_task:'bridgeStartTask',list_tasks:'bridgeListTasks',read_task:'bridgeReadTask',stop_task:'bridgeStopTask',read_log:'bridgeReadLog'} as Record<string,string>)[name]||'bridgeExec';
  try{
   return await remote(method,{...args,requestId,password});
  }catch(error){
   if(name==='stop_task'&&credentialError)throw new Error(`${String(error)}；读取已保存 sudo 凭据失败：${String(credentialError)}`);
   throw error;
  }finally{signal.removeEventListener('abort',cancel);}
 },async()=>{if(shuttingDown){bridgeSessions.clear();return;}await Promise.all([...bridgeSessions].map(id=>remote('disconnect',id).catch(()=>{})));bridgeSessions.clear();});
 ipcMain.on('gooeshell:terminal',(event,method,args)=>{
  if(!trusted(event)||!['terminalInput','terminalBinaryInput','terminalResize','terminalAck'].includes(method)||!Array.isArray(args))return;
  try{
   if(localPty.has(args[0]))(localPty as any)[method](...args);
   else if(workerAvailable&&sessionProfiles.has(args[0]))worker.postMessage({method,args});
  }catch(error){sendEvent({type:'notice',message:error instanceof Error?error.message:String(error)});}
 });
 ipcMain.on('gooeshell:window',(event,action)=>{if(!trusted(event))return;if(action==='minimize')win.minimize();if(action==='maximize')win.isMaximized()?win.unmaximize():win.maximize();if(action==='close')win.close();});
 ipcMain.on('gooeshell:editor-state',(event,state)=>{if(trusted(event)&&typeof state?.dirty==='boolean'&&typeof state?.busy==='boolean')editorState={dirty:state.dirty,busy:state.busy};});
 const dev=process.env.GOOESHELL_DEV_URL;
 if(dev){if(!/^http:\/\/127\.0\.0\.1:5173\/?$/.test(dev))throw new Error('Invalid development URL');await win.loadURL(dev);}else await win.loadFile(path.join(__dirname,'../../dist/index.html'));
 win.show();
 if(windowsUpdate){
  const helper=await confirmWindowsUpdate(userData).catch(()=>sendEvent({type:'notice',message:'新版已启动，但无法写入更新确认。'}));
  if(helper)await confirmInstallation(installation,userData,version,helper).catch(()=>sendEvent({type:'notice',message:'本次更新未能登记，无法确认上一版。'}));
  void cleanInstallation(installation,userData,version,file=>shell.trashItem(file)).then(result=>{
   maintenance='本次移至回收站 '+result.recycled+' 项'+(result.retained?'，另有 '+result.retained+' 个目录已保留，请检查来源、内容或占用。':'。');
  }).catch(()=>{maintenance='无法检查更新记录，未确认的文件已保留。';});
 }
 const updateFailure=path.join(app.getPath('userData'),'updates','last-error.txt');
 try{await fs.unlink(updateFailure);void dialog.showMessageBox(win,{type:'error',title:'更新未完成',message:'更新未能完成，程序目录和配置已保留。',detail:'可能是新版启动失败或程序目录被占用，请检查应用数据目录下 updates 中的日志后重试。'});}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')sendEvent({type:'notice',message:'无法读取更新状态，请检查应用数据目录。'});}
 await mcpBridge.load().catch(error=>sendEvent({type:'notice',message:'MCP 桥接未启动：'+(error instanceof Error?error.message:String(error))}));
 if(activateWhenReady)activateWindow();
});
if(primaryInstance){
 app.on('window-all-closed',shutdown);
 app.on('before-quit',event=>{if(shuttingDown)return;event.preventDefault();if(win&&!win.isDestroyed())win.close();else shutdown();});
}
