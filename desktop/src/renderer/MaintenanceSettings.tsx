import React,{useEffect,useState} from 'react';
import {api} from './api';
import type {MaintenanceStatus,UpdateRelease} from '../shared/update';
import type {AppSettings} from '../shared/types';

import BackupScope,{emptySelection} from './BackupScope';
import {hasSelection,ordinarySelection,type BackupCatalog,type BackupSelection,type SettingSection} from '../shared/backup';

const message=(error:unknown)=>(error instanceof Error?error.message:String(error)).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/,'');
export default function MaintenanceSettings({onBusyChange,onImported}:{onBusyChange:(busy:boolean)=>void;onImported:(settings?:AppSettings, sections?:SettingSection[])=>Promise<void>}){
 const [release,setRelease]=useState<UpdateRelease|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [progress,setProgress]=useState<{received:number;total:number}|null>(null),[downloaded,setDownloaded]=useState<{file:string;canInstall:boolean}|null>(null);
 const [exportPassword,setExportPassword]=useState(''),[exportConfirm,setExportConfirm]=useState('');
 const [selected,setSelected]=useState(false),[importPassword,setImportPassword]=useState('');
 const [catalog,setCatalog]=useState<BackupCatalog|null>(null),[preview,setPreview]=useState<BackupCatalog|null>(null);
 const [exportScope,setExportScope]=useState<BackupSelection>(emptySelection),[importScope,setImportScope]=useState<BackupSelection>(emptySelection);
 const [feedback,setFeedback]=useState<'update'|'export'|'import'>('import');
 const [missingKeys,setMissingKeys]=useState<{id:string;label:string}[]>([]),[keyAnswers,setKeyAnswers]=useState<Record<string,string>>({});
 const [revision,setRevision]=useState(0);
 const [status,setStatus]=useState<MaintenanceStatus|null>(),[refresh,setRefresh]=useState(0);
 useEffect(()=>{
   if(busy)return;
   let active=true;
   api.maintenanceStatus().then(value=>{if(active)setStatus(value);}).catch(()=>{if(active)setStatus(null);});
   return ()=>{active=false;};
 },[busy,refresh]);
 useEffect(()=>{
   let active=true;
   api.backupContents().then(data=>{if(active){setCatalog(data);setExportScope(ordinarySelection(data));}})
     .catch(error=>{if(active)setError(message(error));});
   return ()=>{active=false;};
 },[revision]);
 useEffect(()=>api.onEvent(event=>{if(event.type==='updateProgress')setProgress({received:event.received,total:event.total});}),[]);
 useEffect(()=>()=>{void api.discardConfigPreview();},[]);
 useEffect(()=>{onBusyChange(busy);return()=>onBusyChange(false);},[busy,onBusyChange]);
 const perform=async(fn:()=>Promise<void>,section:typeof feedback='import')=>{setFeedback(section);setError('');setNotice('');setBusy(true);try{await fn();}catch(error){setError(message(error));}finally{setProgress(null);setBusy(false);}};
 const feedbackMessage=<>{notice&&<p className="settings-description" role="status">{notice}</p>}{error&&<div className="form-error" role="alert">{error}</div>}</>;
 async function exportBackup(skipMissing:boolean){
   if(exportPassword!==exportConfirm)throw new Error('两次输入的备份密码不一致');
   const keyPassphrases=skipMissing?Object.fromEntries(missingKeys.map(key=>[key.id,''])):keyAnswers;
   const result=await api.exportConfig({passphrase:exportPassword,selection:exportScope,keyPassphrases});
   if(!result)return;
   if('missing' in result){setMissingKeys(result.missing);return;}
   setMissingKeys([]);setKeyAnswers({});setExportPassword('');setExportConfirm('');
   const note='加密备份已导出。'+(result.omitted.length?'未包含以下项目原先记住的密码：'+result.omitted.join('、')+'。':'');
   setNotice(note+result.warnings.join(' ')+(skipMissing?'这份备份没有包含刚才提示填写的私钥口令，换电脑后需要自己输入。':''));
 }
 return <>
  <h3>检查更新</h3>
  <p className="settings-description">从官方 GitHub 获取正式版并校验下载文件。Windows 可确认退出后更新；macOS 和 Linux 请使用下载的更新包安装。</p>
  <button className="button secondary" disabled={busy} onClick={()=>void perform(async()=>{setRelease(null);setDownloaded(null);setRelease(await api.checkUpdate());},'update')}>检查更新</button>
  {release&&<div className="settings-description" aria-live="polite">
   {release.newer?`发现新版本 ${release.version}（本机 ${release.current}）`:release.current===release.version?`当前已是最新版本（${release.current}）`:`本机版本 ${release.current} 高于 GitHub 最新正式版 ${release.version}，无需更新。`}
   {release.newer&&release.assets.length===0&&'该平台暂无可用更新包。'}
  </div>}
  {release?.newer&&release.assets.map(asset=><button key={asset.name} className="button secondary" disabled={busy} style={{margin:'8px 8px 0 0'}} onClick={()=>void perform(async()=>{setDownloaded(null);setProgress({received:0,total:asset.size});const file=await api.downloadUpdate(asset.name);if(file){setDownloaded(file);setNotice('更新包下载并校验完成。');}},'update')}>下载 {asset.name}</button>)}
  {busy&&progress&&<div className="settings-description">下载中 {Math.floor(progress.received/progress.total*100)}% <button className="text-button" onClick={()=>void api.cancelUpdate()}>取消下载</button></div>}
  {downloaded&&<div className="settings-description">{downloaded.canInstall&&<button className="button primary" disabled={busy} onClick={()=>void perform(async()=>{if(await api.installUpdate())setNotice('正在关闭；如取消退出，可再次尝试安装。');},'update')}>安装并重启</button>} <button className="text-button" onClick={()=>void api.showInFolder(downloaded.file)}>在文件夹中显示更新包</button></div>}
  {status?.previous&&<div className="settings-description">候选版本 {status.previous}，执行前会校验当前目录和候选版本的文件。 <button className="button secondary" disabled={busy} onClick={()=>void perform(async()=>{if(await api.rollbackUpdate())setNotice('正在关闭并准备回退。');},'update')}>回退到 {status.previous}</button></div>}
  {feedback==='update'&&feedbackMessage}
  <h3 style={{marginTop:24}}>运行诊断 <button className="text-button" disabled={busy} onClick={()=>setRefresh(value=>value+1)}>刷新诊断</button></h3>
  <div className="settings-description" aria-live="polite">
   {status?<><div>GooeShell {status.version} · {status.update}</div>
    {status.maintenance&&<div>{status.maintenance}{!status.previous&&' 当前没有可验证的更早版本。'}</div>}
    <div>MCP 桥接 · {status.mcp?'已开启':'未开启'}</div>
    <div>Codex · {status.codex?<>{new Date(status.codex.observedAt).toLocaleString()} 上报的适配器 {status.codex.version}，版本{status.codex.version===status.version?'一致':'不一致'}，路径{status.codex.pathMatch?'一致':'不一致'}。仅代表最近上报的客户端。</>:'尚无 Codex 调用记录，无法确认版本和路径。'}</div>
    <div>SSH · {status.ssh?status.ssh+' 个已连接会话':'未连接'}</div>
    <div>SFTP · {status.sftp.listed+status.sftp.failed?'当前会话最近一次目录读取成功 '+status.sftp.listed+' 个，失败 '+status.sftp.failed+' 个':'尚未读取目录，无法确认'}</div>
   </>:status===null?'无法读取运行状态':'正在读取运行状态…'}
  </div>
  <h3 style={{marginTop:28}}>配置备份</h3>
  <p className="settings-description">选择要导出的内容，并设置备份密码。换电脑时可勾选 SSH 私钥文件。有私钥口令时也请勾选已保存的口令。背景图片仅保存路径。</p>
  {catalog&&<BackupScope catalog={catalog} value={exportScope} onChange={next=>{setExportScope(next);setMissingKeys([]);setKeyAnswers({});}} disabled={busy}/>}
  <div className="form-field" style={{marginTop:12}}><label htmlFor="backup-export-password">设置备份密码（至少 8 个字符）</label><input id="backup-export-password" type="password" autoComplete="new-password" value={exportPassword} disabled={busy} onChange={e=>setExportPassword(e.target.value)}/></div>
  <div className="form-field"><label htmlFor="backup-export-confirm">再次输入备份密码</label><input id="backup-export-confirm" type="password" autoComplete="new-password" value={exportConfirm} disabled={busy} onChange={e=>setExportConfirm(e.target.value)}/></div>
  {missingKeys.map(key=><div className="form-field" key={key.id}><label htmlFor={'recovery-'+key.id}>{key.label} 的原私钥口令</label>
    <input id={'recovery-'+key.id} className="backup-key-passphrase" type="password" autoComplete="off" disabled={busy}
      value={keyAnswers[key.id]??''} onChange={e=>setKeyAnswers({...keyAnswers,[key.id]:e.target.value})}/></div>)}
  {missingKeys.length>0&&<p className="settings-description">要在新电脑上直接登录，请填这把私钥原来的口令。可以把口令一起备份，也可以只带走私钥文件。</p>}
  <button className="button secondary" disabled={busy||!catalog||!hasSelection(exportScope)||missingKeys.some(key=>!keyAnswers[key.id])}
    onClick={()=>void perform(()=>exportBackup(false),'export')}>{missingKeys.length?'验证口令并导出':'导出配置'}</button>
  {missingKeys.length>0&&<button type="button" className="text-button" disabled={busy} onClick={()=>void perform(()=>exportBackup(true),'export')}>保存备份，私钥口令以后再填</button>}
  {feedback==='export'&&feedbackMessage}
  <h3 style={{marginTop:24}}>导入配置</h3>
  <p className="settings-description">选择备份文件，输入密码后可挑选要恢复的内容。连接、身份和命令将与本机记录合并。</p>
  <button className="button secondary" disabled={busy} onClick={()=>void perform(async()=>{setPreview(null);setImportScope(emptySelection);setImportPassword('');setSelected(await api.chooseConfig());})}>选择备份文件</button>{selected&&<span className="settings-description"> 已选择备份</span>}
  {selected&&<><div className="form-field" style={{marginTop:12}}><label htmlFor="backup-import-password">备份密码</label><input id="backup-import-password" type="password" autoComplete="current-password" value={importPassword} disabled={busy} onChange={e=>{setImportPassword(e.target.value);setPreview(null);}}/></div><button className="button secondary" disabled={busy} onClick={()=>void perform(async()=>{const data=await api.previewConfig(importPassword);setPreview(data);setImportScope({...ordinarySelection(data),settings:[]});setImportPassword('');})}>验证并预览</button></>}
  {preview&&<><BackupScope catalog={preview} value={importScope} onChange={setImportScope} restore disabled={busy}/>
    <button className="button primary" disabled={busy||!hasSelection(importScope)} onClick={()=>void perform(async()=>{
      setPreview(null);setSelected(false);
      try {
        const result=await api.importConfig(importScope);
        const settings=importScope.settings.length?(await api.initial()).settings:undefined;
        await onImported(settings,importScope.settings);
        const summary=[];
        if(importScope.connectionIds.length)summary.push(`新增 ${result.added} 个连接，跳过 ${result.skipped} 个已有连接`);
        if(result.privateKeys)summary.push(`已恢复 ${result.privateKeys} 份 SSH 私钥`);
        if(importScope.groupIds.length)summary.push(`${result.groups} 个连接分组`);
        if(importScope.identityIds.length)summary.push(`${result.identities} 个登录身份`);
        if(importScope.commands)summary.push(`新增 ${result.commandsAdded} 条命令，跳过 ${result.commandsSkipped} 条已有命令`);
        if(importScope.settings.length)summary.push(`${importScope.settings.length} 类设置`);
        if(importScope.hostPreferences)summary.push(`${preview.hosts.length} 个地址的指纹偏好`);
        setNotice('导入完成：'+summary.join('，')+'。');
      } catch(error){await onImported();throw error;}
      finally {setCatalog(null);setRevision(previous=>previous+1);}
    })}>合并导入</button></>}
  {feedback==='import'&&feedbackMessage}
 </>;
}
