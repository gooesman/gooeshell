import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {McpBridge} from '../src/main/mcp-bridge';
import {callBridge} from '../src/main/bridge-client';
import {parseMcpCall} from '../src/main/mcp-tools';
import {cli} from '../src/main/cli';

async function fixture(t:TestContext,call:ConstructorParameters<typeof McpBridge>[2]){
  const base=path.resolve('test-output');await fs.mkdir(base,{recursive:true});
  const root=await fs.mkdtemp(path.join(base,'mcp-operations-'));
  const bridge=new McpBridge(root,{command:process.execPath,args:[],env:{}},call,async()=>{});
  t.after(async()=>{await bridge.stop();await fs.rm(root,{recursive:true,force:true});});
  await bridge.setEnabled(true);
  const invoke=(name:string,args:unknown,signal=new AbortController().signal)=>callBridge(bridge.file,name,args,signal) as Promise<any>;
  const command=(name:string,args:unknown)=>cli(['--bridge',bridge.file,name,JSON.stringify(args)],new AbortController().signal,()=>{});
  return {bridge,invoke,command};
}

test('run_commands validates the entire batch and isolates failures in input order',async t=>{
  const seen:string[]=[];
  const {invoke,command}=await fixture(t,async(name,args)=>{
    assert.equal(name,'run_command');assert.equal(args.sudo,false);assert.equal(args.cwd,'/srv');
    seen.push(args.sessionId);
    if(args.sessionId==='gone')throw new Error('SSH 会话已断开');
    if(args.sessionId==='slow')await delay(20);
    return {stdout:args.sessionId,stderr:'',exitCode:args.sessionId==='bad'?7:0,truncated:false,signal:null};
  });
  const args={sessionIds:['slow','gone','bad','ok'],cwd:'/srv',command:'hostname'};
  for(const change of [{sudo:true},{sudo:false},{sessionIds:[]},{sessionIds:['a','a']},{sessionIds:['1','2','3','4','5']},{timeoutMs:60001}]){
    await assert.rejects(invoke('run_commands',{...args,...change}));
  }
  assert.deepEqual(seen,[]);
  const {results}=await invoke('run_commands',args);
  assert.deepEqual(seen,args.sessionIds);assert.deepEqual(results.map((r:any)=>r.sessionId),args.sessionIds);
  assert.equal(results[0].stdout,'slow');assert.match(results[1].error,/已断开/);
  assert.equal(results[2].exitCode,7);assert.equal(results[3].exitCode,0);
  assert.equal(await command('run-commands',args),1);
  assert.equal(await command('run-commands',{...args,sessionIds:['ok']}),0);
});

test('wait_task returns real task results, wakes on stop and sends standard progress',async t=>{
  let running=true,reads=0;
  const args={taskId:randomUUID(),sessionId:'s'};
  const {bridge,invoke,command}=await fixture(t,async(name,input)=>{
    assert.equal(input.taskId,args.taskId);
    if(name==='stop_task')running=false;
    else{assert.equal(name,'read_task');reads++;}
    return {...args,state:running?'running':'exited',exitCode:running?null:7,output:'done'};
  });
  const client=new Client({name:'progress-fixture',version:'1'});
  await client.connect(new StdioClientTransport({command:process.execPath,args:['--import','tsx',path.resolve('src/main/mcp-stdio.ts'),bridge.file],stderr:'pipe'}));
  try{
    const progress:number[]=[];
    const wait=client.callTool({name:'wait_task',arguments:args},undefined,{onprogress:event=>progress.push(event.progress)});
    const deadline=Date.now()+5000;
    while(!reads){assert.ok(Date.now()<deadline);await delay(10);}
    await invoke('stop_task',args);
    const result=await wait;
    assert.equal(result.isError,undefined);
    const value=JSON.parse((result.content as any)[0].text);
    assert.equal(value.exitCode,7);assert.equal(value.timedOut,false);
    assert.deepEqual(progress,[0,1]);
    assert.equal(await command('wait-task',args),7);
  }finally{await client.close();}
});

test('wait_task timeout, cancellation and unknown status do not stop a task',async t=>{
  const args={taskId:randomUUID(),sessionId:'s',timeoutMs:100};
  let reads=0,unknown=false;
  const {invoke,command}=await fixture(t,async(name,input)=>{
    assert.equal(name,'read_task');assert.equal(input.tailLines,200);reads++;
    return {taskId:args.taskId,state:unknown?'unknown':'running',exitCode:null};
  });
  assert.throws(()=>parseMcpCall('wait_task',{...args,timeoutMs:50001}));
  assert.equal((await invoke('wait_task',args)).timedOut,true);
  assert.equal(await command('wait-task',args),2);
  const controller=new AbortController(),before=reads;
  const pending=invoke('wait_task',{...args,timeoutMs:5000},controller.signal);
  const deadline=Date.now()+5000;
  while(reads===before){assert.ok(Date.now()<deadline);await delay(10);}
  controller.abort();await assert.rejects(pending,/abort/i);
  unknown=true;
  const result=await invoke('wait_task',args);
  assert.equal(result.state,'unknown');assert.equal(result.timedOut,false);assert.equal(result.exitCode,null);
});

test('wait_task bounds a stalled status read and detects a detached task finishing without another client',async t=>{
  const args={taskId:randomUUID(),sessionId:'s',timeoutMs:100};
  let cancelled=false,reads=0;
  const {invoke}=await fixture(t,async(name,_args,signal)=>{
    assert.equal(name,'read_task');reads++;
    if(reads===1){
      await delay(1500,undefined,{signal}).catch(error=>{cancelled=true;throw error;});
    }
    return {taskId:args.taskId,state:reads===3?'exited':'running',exitCode:reads===3?0:null};
  });
  const timeout=await invoke('wait_task',args);
  assert.equal(cancelled,true);assert.equal(timeout.timedOut,true);assert.equal(timeout.exitCode,null);
  const completed=await invoke('wait_task',{...args,timeoutMs:5000});
  assert.equal(completed.state,'exited');assert.equal(completed.exitCode,0);assert.equal(completed.timedOut,false);
  assert.equal(reads,3);
});

test('pause_transfer distinguishes requested and actual pause, stop_transfers reports each explicit ID',async t=>{
  const [active,done,archive,server,missing]=Array.from({length:5},()=>randomUUID());
  const cancelled:string[]=[];
  let individual=false;
  const {invoke,command}=await fixture(t,async(name,args)=>{
    const id=args.transferId;
    if(name==='read_transfer'){
      if(id===missing)throw new Error('传输任务不存在');
      return {id,state:id===done?'completed':'queued',mode:id===archive?'archive':'direct',
        direction:id===server?'server':'download',paused:true,individuallyPaused:individual};
    }
    if(name==='pause_transfer'){individual=args.paused;return;}
    assert.equal(name,'stop_transfer');cancelled.push(id);
    return {transferId:id,cancelRequested:true};
  });
  const pause=(transferId:string,paused:boolean)=>invoke('pause_transfer',{transferId,paused});
  for(const id of [archive,server,done,missing])await assert.rejects(pause(id,true));
  assert.equal((await pause(active,true)).individuallyPaused,true);
  const result=await pause(active,false);
  assert.equal(result.individuallyPaused,false);assert.equal(result.paused,true);
  for(const transferIds of [[],[active,active],[active,'invalid'],Array.from({length:101},()=>randomUUID())]){
    await assert.rejects(invoke('stop_transfers',{transferIds}));
  }
  assert.deepEqual(cancelled,[]);
  const transferIds=[active,done,missing,server];
  const {results}=await invoke('stop_transfers',{transferIds});
  assert.deepEqual(results.map((item:any)=>item.transferId),transferIds);
  assert.deepEqual(results.map((item:any)=>item.cancelRequested),[true,false,false,true]);
  assert.match(results[2].error,/不存在/);assert.deepEqual(cancelled,[active,server]);
  assert.equal(await command('stop-transfers',{transferIds:[missing]}),1);
});
