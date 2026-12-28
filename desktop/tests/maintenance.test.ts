import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {createUpdatePlan,prepareWindowsRollback,discardWindowsUpdate} from '../src/main/update-install';
import {confirmInstallation,inspectInstallation,cleanInstallation} from '../src/main/update-history';

async function release(dir:string,version:string){
 await fs.mkdir(path.join(dir,'resources'),{recursive:true});
 const exe=Buffer.alloc(256);exe.write('MZ');exe.writeUInt32LE(80,60);exe.write('PE\0\0',80);exe.writeUInt16LE(0x8664,84);
 await fs.writeFile(path.join(dir,'GooeShell.exe'),exe);
 await fs.writeFile(path.join(dir,'BUILD.txt'),'a'.repeat(40));
 await fs.writeFile(path.join(dir,'resources','app.asar'),version);
}
async function fixture(t:import('node:test').TestContext){
 const base=path.resolve('../.build');await fs.mkdir(base,{recursive:true});
 const root=await fs.mkdtemp(path.join(base,'maint-history-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const current=path.join(root,'application'),data=path.join(root,'data');
 await release(current,'1.6.0');
 async function prepare(from:string,to:string){
  const stage=await fs.mkdtemp(path.join(root,'.gooeshell-update-'));await release(stage,to);
  return createUpdatePlan(current,stage,data,from,to);
 }
 async function upgrade(from:string,to:string){
  const plan=await prepare(from,to);
  await fs.rename(current,plan.backup);await fs.rename(plan.stage,current);
  await confirmInstallation(current,data,to,plan.helper);
  return plan;
 }
 return{root,current,data,prepare,upgrade};
}

test('rollback uses only the recorded previous build, preserves it on cancel and rejects changed files',async t=>{
 const {root,current,data,upgrade}=await fixture(t);
 const original=await upgrade('1.6.0','1.6.1');
 const foreign=path.join(root,'other');await release(foreign,'1.6.1');
 assert.equal((await inspectInstallation(foreign,data,'1.6.1')).previous,undefined);
 assert.equal((await inspectInstallation(current,data,'1.6.1')).previous,'1.6.0');
 const rollback=await prepareWindowsRollback(current,data,'1.6.1','1.6.0');
 assert.equal(await fs.readFile(path.join(rollback.stage,'resources','app.asar'),'utf8'),'1.6.0');
 await discardWindowsUpdate(rollback);
 assert.equal(await fs.readFile(path.join(original.backup,'resources','app.asar'),'utf8'),'1.6.0');
 assert.equal(await fs.readFile(path.join(current,'resources','app.asar'),'utf8'),'1.6.1');
 await fs.writeFile(path.join(original.backup,'notes.txt'),'keep');
 await assert.rejects(prepareWindowsRollback(current,data,'1.6.1','1.6.0'));
 assert.equal(await fs.readFile(path.join(original.backup,'notes.txt'),'utf8'),'keep');
});

test('cleanup retains the last version, unmanaged, modified and foreign folders and handles only expired verified copies',async t=>{
 const {root,current,data,prepare,upgrade}=await fixture(t);
 const unmanaged=await upgrade('1.6.0','1.6.1'),expired=await upgrade('1.6.1','1.6.2');
 const modified=await upgrade('1.6.2','1.6.3'),latest=await upgrade('1.6.3','1.6.4');
 await fs.writeFile(path.join(modified.backup,'user.txt'),'keep');
 const unknown=await fs.mkdtemp(path.join(root,'.gooeshell-update-'));
 const temporary=await prepare('1.6.4','1.6.5');
 const moved:string[]=[];
 const clean=(now:number)=>cleanInstallation(current,data,'1.6.4',async file=>{moved.push(file);},now,async()=>{});
 await clean(Date.now());
 assert.deepEqual(moved,[]);
 await clean(Date.now()+8*86400_000);
 assert(moved.includes(expired.backup));assert(moved.includes(temporary.stage));
 assert(moved.includes(temporary.helper));
 for(const keep of [latest.backup,unmanaged.backup,modified.backup,unknown,current,data])assert(!moved.includes(keep));
});

test('a copied directory with identical bytes cannot replace the recorded backup',async t=>{
 const {root,current,data,upgrade}=await fixture(t);
 const plan=await upgrade('1.6.0','1.6.1');
 const moved=path.join(root,'original');
 await fs.rename(plan.backup,moved);await fs.cp(moved,plan.backup,{recursive:true});
 await assert.rejects(prepareWindowsRollback(current,data,'1.6.1','1.6.0'));
});

test('rollback preserves the user data and the newer program, without offering an upgrade as a downgrade',async t=>{
 const {current,data,upgrade}=await fixture(t);
 const previous=await upgrade('1.6.0','1.6.1');
 await fs.writeFile(path.join(data,'settings.json'),'untouched');
 const plan=await prepareWindowsRollback(current,data,'1.6.1','1.6.0');
 await fs.rename(current,plan.backup);await fs.rename(plan.stage,current);
 await confirmInstallation(current,data,'1.6.0',plan.helper);
 assert.equal(await fs.readFile(path.join(data,'settings.json'),'utf8'),'untouched');
 assert.equal(await fs.readFile(path.join(plan.backup,'resources','app.asar'),'utf8'),'1.6.1');
 assert.equal(await fs.readFile(path.join(previous.backup,'resources','app.asar'),'utf8'),'1.6.0');
 assert.equal((await inspectInstallation(current,data,'1.6.0')).previous,undefined);
 await assert.rejects(prepareWindowsRollback(current,data,'1.6.0','1.6.1'));
});

test('cleanup skips links, changed scripts and occupied archives',async t=>{
 const {root,current,data,prepare,upgrade}=await fixture(t);
 await upgrade('1.6.0','1.6.1');
 const busy=await upgrade('1.6.1','1.6.2');
 await upgrade('1.6.2','1.6.3');
 const plan=await prepare('1.6.3','1.6.4');
 await fs.writeFile(plan.helper,'user file');
 const moved=path.join(root,'elsewhere');
 await fs.rename(plan.stage,moved);await fs.symlink(moved,plan.stage,process.platform==='win32'?'junction':'dir');
 const attempts:string[]=[];
 const result=await cleanInstallation(current,data,'1.6.3',async file=>{
  attempts.push(file);
  if(file===busy.backup)throw new Error('occupied');
 },Date.now()+8*86400_000,async()=>{});
 assert(attempts.includes(busy.backup));assert(!attempts.includes(plan.helper));assert(!attempts.includes(plan.stage));
 assert.equal(result.retained,3);
});

test('corrupt history cannot authorize rollback or cleanup and does not block later upgrades',async t=>{
 const {current,data,upgrade}=await fixture(t);
 const bad=await upgrade('1.6.0','1.6.1');
 await fs.writeFile(bad.helper+'.installed.json','{invalid');
 assert.equal((await inspectInstallation(current,data,'1.6.1')).previous,undefined);
 await assert.rejects(prepareWindowsRollback(current,data,'1.6.1','1.6.0'));
 const next=await upgrade('1.6.1','1.6.2');
 assert.equal((await inspectInstallation(current,data,'1.6.2')).previous,'1.6.1');
 const attempts:string[]=[];
 await cleanInstallation(current,data,'1.6.2',async file=>{attempts.push(file);},Date.now()+8*86400_000,async()=>{});
 assert(!attempts.includes(bad.backup));assert(!attempts.includes(bad.helper));assert(!attempts.includes(next.backup));
});

test('ordinary upgrades still produce a helper with a warning when the old build cannot be registered',async t=>{
 const {current,data,prepare}=await fixture(t);
 await fs.writeFile(path.join(current,'BUILD.txt'),'legacy');
 const plan=await prepare('1.6.0','1.6.1');
 assert.equal(plan.unregistered,true);
 assert((await fs.stat(plan.helper)).isFile());
 assert.equal((await inspectInstallation(current,data,'1.6.0')).previous,undefined);
 await discardWindowsUpdate(plan);
 assert.deepEqual(await fs.readdir(path.join(data,'updates')),[]);
});

test('failed registration never permits rollback and a nested configuration always blocks replacement',async t=>{
 const {root,current,data,upgrade}=await fixture(t);
 await upgrade('1.6.0','1.6.1');
 const write=fs.writeFile;
 t.mock.method(fs,'writeFile',async(file:string,...args:any[])=>{
  if(file.endsWith('.pending.json'))throw new Error('fixture registration failure');
  return write(file,args[0],args[1]);
 });
 await assert.rejects(prepareWindowsRollback(current,data,'1.6.1','1.6.0'),/registration failure/);
 assert.deepEqual((await fs.readdir(root)).filter(name=>name.startsWith('.gooeshell-update-')),[]);
 const stage=await fs.mkdtemp(path.join(root,'.gooeshell-update-'));await release(stage,'1.6.2');
 await assert.rejects(createUpdatePlan(current,stage,path.join(current,'config'),'1.6.1','1.6.2'),/配置目录/);
});

test('recheck the directory identity and contents after the process check before recycling',async t=>{
 const {root,current,data,prepare}=await fixture(t);
 const changed=await prepare('1.6.0','1.6.1'),swapped=await prepare('1.6.0','1.6.1');
 const attempts:string[]=[],checks:string[]=[];
 await cleanInstallation(current,data,'1.6.0',async file=>{attempts.push(file);},Date.now()+8*86400_000,async dir=>{
  checks.push(dir);
  if(dir===changed.stage)await fs.writeFile(path.join(dir,'notes.txt'),'keep');
  if(dir===swapped.stage){
   const moved=path.join(root,'saved-original');
   await fs.rename(dir,moved);await fs.cp(moved,dir,{recursive:true});
  }
 });
 assert.deepEqual(checks.sort(),[changed.stage,swapped.stage].sort());
 assert(!attempts.includes(changed.stage));assert(!attempts.includes(swapped.stage));
});
