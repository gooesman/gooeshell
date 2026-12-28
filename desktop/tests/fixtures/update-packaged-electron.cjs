const {app,dialog}=require('electron');
const {promises:fs,mkdirSync,existsSync}=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const dir=process.env.GOOESHELL_UPDATE_FIXTURE;
if(!dir||!path.isAbsolute(dir)||!path.basename(dir).startsWith('update-electron-'))throw new Error('Isolated fixture directory required');
const updated=existsSync(path.join(__dirname,'fixture.txt'));
mkdirSync(path.join(dir,'data'),{recursive:true});app.setPath('userData',path.join(dir,'data'));app.setVersion(updated?'9.9.9':'1.4.1');
const assetName='GooeShell-9.9.9-win-x64.zip';
const archive=path.join(dir,'fixture.zip'),download=path.join(dir,assetName);
const root='https://github.com/gooesman/gooeshell/releases';
dialog.showSaveDialog=async()=>({canceled:false,filePath:download});
let warned=false;
dialog.showMessageBox=async(_win,options)=>{
 if(options.title==='无法登记回退版本')warned=options.defaultId===0&&options.cancelId===0&&options.message.includes('无法在应用内回退');
 return {response:1,checkboxChecked:false};
};
let cancelled=false;
dialog.showMessageBoxSync=(_win,options)=>{cancelled=options.title==='未保存的修改';return 0;};
let window;
const evalJs=code=>window.webContents.executeJavaScript(code);
const call=(method,...args)=>evalJs(`window.gooeshell[${JSON.stringify(method)}](...${JSON.stringify(args)})`);
async function run(){
 if(updated){
  let status;
  for(let i=0;i<100;i++){
   status=await call('maintenanceStatus');if(status.previous)break;
   await new Promise(resolve=>setTimeout(resolve,50));
  }
  if(status.previous!=='1.4.1')throw new Error('Previous version not registered: '+JSON.stringify(status));
  let prompted=false;
  dialog.showMessageBox=async(_win,options)=>{
   prompted=options.title==='回退版本'&&options.message.includes('1.4.1')&&options.defaultId===0;
   return {response:0,checkboxChecked:false};
  };
  if(await call('rollbackUpdate')||!prompted)throw new Error('Expected cancelled rollback confirmation');
  await fs.writeFile(path.join(dir,'new-window-loaded'),app.getVersion());
  for(let i=0;i<300&&!existsSync(path.join(dir,'try-rollback'));i++)await new Promise(resolve=>setTimeout(resolve,100));
  if(!existsSync(path.join(dir,'try-rollback')))throw new Error('Fixture did not confirm update checks');
  dialog.showMessageBox=async(_win,options)=>({response:options.title==='回退版本'?1:0,checkboxChecked:false});
  if(!await call('rollbackUpdate'))throw new Error('Rollback not started');
  return;
 }
 if(existsSync(path.join(dir,'try-rollback'))){
  await fs.writeFile(path.join(dir,'rolled-back'),app.getVersion());
  setTimeout(()=>app.quit(),500);
  return;
 }
 if(existsSync(path.join(dir,'install-started')))throw new Error('Unexpected rollback to the original fixture');
 const payload=await fs.readFile(archive),asset={name:assetName,state:'uploaded',size:payload.length,digest:'sha256:'+createHash('sha256').update(payload).digest('hex'),browser_download_url:root+'/download/v9.9.9/'+assetName};
 global.fetch=async url=>String(url).includes('api.github.com')?new Response(JSON.stringify({tag_name:'v9.9.9',draft:false,prerelease:false,html_url:root+'/tag/v9.9.9',assets:[asset]})):new Response(payload);
 await call('checkUpdate');await call('downloadUpdate',assetName);
 if(!app.isPackaged)throw new Error('Expected a packaged Electron application');
 const race=process.env.GOOESHELL_UPDATE_RACE;
 if(race==='preparing'){
  const write=fs.writeFile;
  fs.writeFile=async(file,...args)=>{
   await write(file,...args);
   if(typeof file==='string'&&file.endsWith('.cmd')){
    await write(path.join(dir,'race-started'),race);
    window.close();
    await new Promise(resolve=>setTimeout(resolve,750));
    await call('editorState',{dirty:true,busy:false});
   }
  };
 }else await call('editorState',{dirty:true,busy:false});
 if(race==='cleaning'){
  const disk=require('original-fs').promises,remove=disk.rm;
  disk.rm=async(file,...args)=>{
   if(path.basename(file).startsWith('.gooeshell-update-')){
    await fs.writeFile(path.join(dir,'race-started'),race);
    await new Promise(resolve=>setTimeout(resolve,750));
   }
   return remove(file,...args);
  };
 }
 await call('installUpdate');
 if(Boolean(race)!==warned)throw new Error('Unexpected rollback registration warning state');
 if(!cancelled)throw new Error('Expected unsaved editor confirmation');
 if(race){await call('editorState',{dirty:false,busy:false});app.quit();return;}
 for(let i=0;i<300;i++){
  const stages=(await fs.readdir(dir)).filter(name=>name.startsWith('.gooeshell-update-'));
  const helpers=(await fs.readdir(path.join(dir,'data','updates'))).filter(name=>name.endsWith('.cmd'));
  if(!stages.length&&!helpers.length)break;
  if(i===299)throw new Error('Cancelled update left staging files: '+[...stages,...helpers].join(', '));
  await new Promise(resolve=>setTimeout(resolve,50));
 }
 await call('editorState',{dirty:false,busy:false});
 await fs.writeFile(path.join(dir,'install-started'),'yes');
 void call('installUpdate').catch(async error=>{if(!window.isDestroyed()){await fs.writeFile(path.join(dir,'error.txt'),error.stack||String(error));app.exit(1);}});
}
app.on('browser-window-created',(_event,created)=>{window=created;window.on('show',()=>window.hide());window.webContents.once('did-finish-load',()=>void run().catch(async error=>{await fs.writeFile(path.join(dir,'error.txt'),error.stack||String(error));app.exit(1);}));});
try{require(process.env.GOOESHELL_UPDATE_MAIN);}catch(error){console.error(error);app.exit(1);}
