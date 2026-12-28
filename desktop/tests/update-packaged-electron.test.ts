import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {execFileSync,spawn} from 'node:child_process';

for(const race of ['preparing','cleaning',''])test(race?'Electron update handles shutdown while '+race:'Electron update cleans up after cancellation, retries and confirms the new window loaded',{
 skip:process.platform!=='win32'||process.env.GOOESHELL_UPDATE_ELECTRON_TEST!=='1',timeout:120000,
},async t=>{
 const base=path.resolve('../.build');await fs.mkdir(base,{recursive:true});
 const root=await fs.mkdtemp(path.join(base,'update-electron-'));t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:20,retryDelay:250}));
 const application=path.join(root,'application'),source=path.join(root,'fixture-source');
 await fs.cp(path.resolve('node_modules/electron/dist'),application,{recursive:true});
 await fs.rename(path.join(application,'electron.exe'),path.join(application,'GooeShell.exe'));
 const appSource=path.join(root,'packaged-source');await fs.mkdir(appSource);
 await fs.copyFile(path.resolve('tests/fixtures/update-packaged-electron.cjs'),path.join(appSource,'main.cjs'));
 await fs.writeFile(path.join(appSource,'package.json'),JSON.stringify({name:'update-fixture',version:'1.4.1',main:'main.cjs'}));
 execFileSync(process.execPath,[path.resolve('node_modules/@electron/asar/bin/asar.js'),'pack',appSource,path.join(application,'resources','app.asar')],{windowsHide:true});
 await fs.copyFile(path.resolve('assets/icon.png'),path.join(application,'resources','icon.png'));
 if(race){
  await fs.mkdir(path.join(source,'resources'),{recursive:true});
  await fs.copyFile(path.join(process.env.SystemRoot!,'System32','findstr.exe'),path.join(source,'GooeShell.exe'));
 }else{
  await fs.writeFile(path.join(application,'BUILD.txt'),'a'.repeat(40));
  await fs.cp(application,source,{recursive:true});
  await fs.writeFile(path.join(source,'BUILD.txt'),'b'.repeat(40));
 }
 await fs.writeFile(path.join(appSource,'fixture.txt'),'updated-fixture');
 execFileSync(process.execPath,[path.resolve('node_modules/@electron/asar/bin/asar.js'),'pack',appSource,path.join(source,'resources','app.asar')],{windowsHide:true});
 const expected=await fs.readFile(path.join(source,'resources','app.asar'));
 const original=await fs.readFile(path.join(application,'resources','app.asar'));
 execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command','Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:GOOESHELL_FIXTURE,$env:GOOESHELL_ZIP,[IO.Compression.CompressionLevel]::Fastest,$false)'],{windowsHide:true,env:{...process.env,GOOESHELL_FIXTURE:source,GOOESHELL_ZIP:path.join(root,'fixture.zip')}});
 const env={...process.env,GOOESHELL_UPDATE_FIXTURE:root,GOOESHELL_UPDATE_MAIN:path.resolve('dist-main/main/main.js'),GOOESHELL_UPDATE_RACE:race};delete env.ELECTRON_RUN_AS_NODE;delete env.GOOESHELL_DEV_URL;
 const app=spawn(path.join(application,'GooeShell.exe'),[],{windowsHide:true,env,stdio:['ignore','ignore','pipe']});let errors='';app.stderr.on('data',chunk=>errors+=chunk);
 t.after(()=>{if(app.exitCode===null)app.kill();});
 const exit=await new Promise<number|null>((resolve,reject)=>{app.once('error',reject);app.once('exit',resolve);});
 const fixtureError=await fs.readFile(path.join(root,'error.txt'),'utf8').catch(()=>'');assert.equal(exit,0,fixtureError||errors);
 const updates=path.join(root,'data','updates');
 if(race){
  assert.equal(await fs.readFile(path.join(root,'race-started'),'utf8'),race);
  assert.deepEqual((await fs.readdir(root)).filter(name=>name.startsWith('.gooeshell-update-')),[]);
  assert.deepEqual(await fs.readdir(updates),[]);
  assert.deepEqual(await fs.readFile(path.join(root,'GooeShell-9.9.9-win-x64.zip')),await fs.readFile(path.join(root,'fixture.zip')));
  return;
 }
 assert.equal(await fs.readFile(path.join(root,'install-started'),'utf8'),'yes');
 const logName=(await fs.readdir(updates)).find(name=>name.endsWith('.log'));
 assert(logName);
 for(let i=0;i<300;i++){
  const error=await fs.readFile(path.join(root,'error.txt'),'utf8').catch(()=>'');assert(!error,error);
  if((await fs.readFile(path.join(updates,logName),'utf8')).includes('Update startup confirmed.')&&await fs.stat(path.join(root,'new-window-loaded')).catch(()=>false))break;
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 const result=await fs.readFile(path.join(application,'resources','app.asar')).catch(()=>Buffer.alloc(0));
 const updateFiles=await fs.readdir(path.join(root,'data','updates')).catch(()=>[]);
 const logs=await Promise.all(updateFiles.filter(name=>name.endsWith('.log')||name.endsWith('.pid')).map(async name=>`${name}: ${await fs.readFile(path.join(root,'data','updates',name),'utf8')}`));
 assert.deepEqual(result,expected,logs.join('\n'));
 assert.match(logs.join('\n'),/Update startup confirmed/);
 assert.equal(await fs.readFile(path.join(root,'new-window-loaded'),'utf8'),'9.9.9');
 assert(!updateFiles.some(name=>name.endsWith('.ready')||name==='last-error.txt'));
 assert.equal(updateFiles.filter(name=>name.endsWith('.installed.json')).length,1);
 assert(!updateFiles.some(name=>name.endsWith('.pending.json')));
 const backups=(await fs.readdir(root)).filter(name=>name.startsWith('.gooeshell-previous-'));
 assert.equal(backups.length,1);assert((await fs.stat(path.join(root,backups[0],'GooeShell.exe'))).size>1000000);
 await fs.writeFile(path.join(root,'data','user-marker'),'keep');
 await fs.writeFile(path.join(root,'try-rollback'),'yes');
 for(let i=0;i<400;i++){
  const error=await fs.readFile(path.join(root,'error.txt'),'utf8').catch(()=>'');assert(!error,error);
  const records=await fs.readdir(updates);
  if(records.filter(name=>name.endsWith('.installed.json')).length===2&&await fs.stat(path.join(root,'rolled-back')).catch(()=>false))break;
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 assert.equal(await fs.readFile(path.join(root,'rolled-back'),'utf8'),'1.4.1');
 assert.deepEqual(await fs.readFile(path.join(application,'resources','app.asar')),original);
 assert.equal(await fs.readFile(path.join(root,'data','user-marker'),'utf8'),'keep');
 assert.equal((await fs.readdir(updates)).filter(name=>name.endsWith('.installed.json')).length,2);
});
