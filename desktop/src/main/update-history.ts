import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import * as fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import type {WindowsUpdatePlan} from './update-install';

// Read app.asar as one physical file, without mounting or executing the old application.
export const disk:typeof fs=process.versions.electron?require('original-fs'):fs;
const files=disk.promises;
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const normalized=(file:string)=>process.platform==='win32'?path.resolve(file).toLowerCase():path.resolve(file);
const owner=(dir:string,data:string)=>hash(JSON.stringify([normalized(dir),normalized(data)]));
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const build=z.object({version:z.string().regex(/^\d+\.\d+\.\d+$/),digest,directory:digest});
const record=z.object({format:z.literal('gooeshell-update-1'),owner:digest,created:z.number().int().positive(),
 stage:z.string().regex(/^\.gooeshell-update-[a-zA-Z0-9]{6}$/),script:digest,from:build,to:build});
const entry=/^update-([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.cmd\.(pending|installed)\.json$/;
const retention=7*86400_000;

async function checkInactive(file:string){
  const system=process.env.SystemRoot;
  if(!system)throw new Error('无法确认目录是否占用');
  await promisify(execFile)(path.join(system,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',
   "$ErrorActionPreference='Stop'; foreach($p in [Diagnostics.Process]::GetProcessesByName('GooeShell')){ if(!$p.MainModule.FileName -or ([IO.Path]::GetDirectoryName($p.MainModule.FileName) -eq $env:GOOESHELL_CANDIDATE)){ exit 1 } }"],
   {windowsHide:true,timeout:10000,env:{...process.env,GOOESHELL_CANDIDATE:file}});
}

function outside(dir:string,data:string){
 const relative=path.relative(normalized(dir),normalized(data));
 return relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative);
}
async function plain(file:string,directory=false){
 const stat=await files.lstat(file);
 if(stat.isSymbolicLink()||(directory?!stat.isDirectory():!stat.isFile()||stat.nlink!==1))throw new Error('更新目录包含链接或特殊文件');
 return stat;
}
export async function validateRoot(dir:string,data:string){
 await plain(dir,true);
 if(normalized(await files.realpath(dir))!==normalized(dir)||!outside(dir,data)||!outside(dir,await files.realpath(data)))throw new Error('更新目录与配置目录重叠或包含链接');
}
async function directoryId(dir:string){
 const stat=await files.lstat(dir,{bigint:true});
 if(!stat.isDirectory()||!stat.ino)throw new Error('无法确认程序目录标识');
 return hash(String(stat.dev)+'/'+String(stat.ino));
}
async function validateBuild(dir:string,data:string){
 await validateRoot(dir,data);
 await plain(path.join(dir,'resources'),true);
 const revision=path.join(dir,'BUILD.txt'),exe=path.join(dir,'GooeShell.exe');
 if((await plain(revision)).size>128||!/^[0-9a-f]{40}$/i.test((await files.readFile(revision,'utf8')).trim())||!(await plain(path.join(dir,'resources','app.asar'))).size)throw new Error('未找到有效的正式版构建信息');
 await plain(exe);
 const file=await files.open(exe,'r'),header=Buffer.alloc(4096);
 try{await file.read(header,0,header.length,0);}finally{await file.close();}
 const offset=header.readUInt32LE(60);
 if(header.readUInt16LE()!==0x5a4d||offset+6>header.length||header.readUInt32LE(offset)!==0x4550||header.readUInt16LE(offset+4)!==0x8664)throw new Error('不是有效的 Windows x64 程序');
}
async function fileHash(file:string){
 const result=createHash('sha256');
 for await(const chunk of disk.createReadStream(file))result.update(chunk);
 return result.digest('hex');
}
async function snapshot(dir:string,data:string){
 await validateBuild(dir,data);
 const sum=createHash('sha256');
 let count=0,bytes=0;
 async function visit(sub:string){
  const entries=await files.readdir(sub,{withFileTypes:true});
  for(const item of entries.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
   const file=path.join(sub,item.name),stat=await plain(file,item.isDirectory());
   if(++count>50000||(bytes+=stat.size)>4294967296)throw new Error('程序目录过大，无法验证');
   sum.update(JSON.stringify([path.relative(dir,file),item.isDirectory()?null:await fileHash(file)]));
   if(item.isDirectory())await visit(file);
  }
 }
 await visit(dir);
 return sum.digest('hex');
}

async function history(current:string,data:string){
 const folder=path.join(data,'updates');
 const names=await files.readdir(folder).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
 if(names.length)await plain(folder,true);
 const result=[];
 for(const name of names){
  const match=entry.exec(name);if(!match)continue;
  const file=path.join(folder,name);
  let row:z.infer<typeof record>;
  try{
   if((await plain(file)).size>4096)continue;
   row=record.parse(JSON.parse(await files.readFile(file,'utf8')));
  }catch{continue;} // Invalid records confer no authority over any directory.
  if(row.owner!==owner(current,data))continue;
  const helper=path.join(folder,'update-'+match[1]+'.cmd');
  const backup=path.join(path.dirname(current),'.gooeshell-previous-'+match[1]);
  result.push({...row,helper,backup,installed:match[2]==='installed',stage:path.join(path.dirname(current),row.stage)});
 }
 return result.sort((a,b)=>b.created-a.created);
}

export async function registerInstallation(plan:WindowsUpdatePlan,data:string,from:string,to:string){
 const {current,stage,helper}=plan;
 const rows=await history(current,data);
 const describe=async(dir:string,version:string)=>({version,directory:await directoryId(dir),digest:await snapshot(dir,data)});
 const row=record.parse({format:'gooeshell-update-1',owner:owner(current,data),created:Math.max(Date.now(),(rows[0]?.created??0)+1),
  stage:path.basename(stage),script:await fileHash(helper),from:await describe(current,from),to:await describe(stage,to)});
 await files.writeFile(helper+'.pending.json',JSON.stringify(row),{flag:'wx'});
}

export async function confirmInstallation(current:string,data:string,version:string,helper:string){
 if(!disk.existsSync(helper+'.pending.json'))return;
 const row=(await history(current,data)).find(item=>item.helper===helper&&!item.installed);
 if(!row||row.to.version!==version||disk.existsSync(row.stage)||disk.existsSync(helper+'.installed.json')||
    await directoryId(current)!==row.to.directory||await directoryId(row.backup)!==row.from.directory)throw new Error('更新记录不匹配');
 await validateBuild(row.backup,data);
 await files.rename(helper+'.pending.json',helper+'.installed.json');
}

export async function inspectInstallation(current:string,data:string,version:string){
 const latest=(await history(current,data)).find(row=>row.installed);
 if(!latest||latest.to.version!==version||latest.from.version.localeCompare(version,'en',{numeric:true})>=0)return {};
 if(await directoryId(current)!==latest.to.directory||await directoryId(latest.backup)!==latest.from.directory)throw new Error('程序目录已被替换');
 await validateBuild(latest.backup,data);
 return {previous:latest.from.version};
}

export async function stageRollback(current:string,data:string,version:string,previous:string){
 const latest=(await history(current,data)).find(row=>row.installed);
 if(!latest||latest.to.version!==version||latest.from.version!==previous||previous.localeCompare(version,'en',{numeric:true})>=0)throw new Error('没有与当前安装匹配的上一正式版');
 if(await directoryId(current)!==latest.to.directory||await directoryId(latest.backup)!==latest.from.directory)throw new Error('程序目录已被替换');
 if(await snapshot(current,data)!==latest.to.digest||await snapshot(latest.backup,data)!==latest.from.digest)throw new Error('程序目录内容已改变，已停止回退');
 const stage=await files.mkdtemp(path.join(path.dirname(current),'.gooeshell-update-'));
 try{
  // Electron's original-fs rejects an existing destination, including the empty staging directory.
  for(const name of await files.readdir(latest.backup)){
   await files.cp(path.join(latest.backup,name),path.join(stage,name),{recursive:true,force:false,errorOnExist:true});
  }
  if(await snapshot(stage,data)!==latest.from.digest)throw new Error('上一版复制校验失败');
  return stage;
 }catch(error){await files.rm(stage,{recursive:true,force:true});throw error;}
}

// Only recycle an older program when it still matches a package we unpacked ourselves.
// The first installation may contain personal files, so its snapshot alone never grants cleanup.
export async function cleanInstallation(current:string,data:string,version:string,trash:(file:string)=>Promise<void>,now=Date.now(),verifyInactive=checkInactive){
 const rows=await history(current,data),latest=rows.find(row=>row.installed);
 const siblings=await files.readdir(path.dirname(current),{withFileTypes:true});
 const candidates=new Set(siblings.filter(item=>!item.isFile()&&/^\.gooeshell-(previous|update)-/.test(item.name)).map(item=>item.name));
 if(latest){
  if(latest.to.version!==version||await directoryId(current)!==latest.to.directory)return{recycled:0,retained:candidates.size};
  candidates.delete(path.basename(latest.backup));
 }
 let recycled=0;
 for(const row of rows){
  if(row.created>now-retention)continue;
  const older=row.installed&&row!==latest&&rows.some(prior=>prior.installed&&prior.created<row.created&&
   prior.from.version.localeCompare(prior.to.version,'en',{numeric:true})<0&&prior.to.directory===row.from.directory&&
   prior.to.digest===row.from.digest&&prior.to.version===row.from.version);
  const target=older?row.backup:!row.installed&&!disk.existsSync(row.backup)?row.stage:undefined;
  if(target&&candidates.has(path.basename(target))&&normalized(target)!==normalized(current)){
   try{
    const expected=older?row.from:row.to;
    if(await directoryId(target)===expected.directory&&await snapshot(target,data)===expected.digest){
     await verifyInactive(target);
     if(await directoryId(target)!==expected.directory||await snapshot(target,data)!==expected.digest||await directoryId(target)!==expected.directory)continue;
     await trash(target);candidates.delete(path.basename(target));recycled++;
    }
   }catch{/* A changed, linked or busy directory must be left alone. */}
  }
  if(disk.existsSync(row.helper)){
   try{
    await plain(row.helper);
    if(await fileHash(row.helper)===row.script){await trash(row.helper);recycled++;}
   }catch{/* Keep changed or busy helper files. */}
  }
 }
 return{recycled,retained:candidates.size};
}
