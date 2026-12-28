import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {request as httpRequest} from 'node:http';
import {createServer} from 'node:net';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {McpBridge} from '../src/main/mcp-bridge';
import {callBridge} from '../src/main/bridge-client';
import {GOOESHELL_MCP_INSTRUCTIONS} from '../src/shared/mcp-instructions';

test('waiting transfers and commands have separate bounded slots with transfer controls available',async t=>{
  const base=path.resolve('test-output');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'mcp-slots-'));
  const pending:Array<()=>void>=[];
  const bridge=new McpBridge(root,{command:process.execPath,args:[],env:{}},async(name,_args,signal)=>{
    if(name==='wait_transfer'||name==='run_command')await new Promise<void>(resolve=>{
      pending.push(resolve);signal.addEventListener('abort',()=>resolve(),{once:true});
    });
    return name;
  },async()=>{});
  t.after(async()=>{await bridge.stop();await fs.rm(root,{recursive:true,force:true});});
  await bridge.setEnabled(true);
  const {port,token}=JSON.parse(await fs.readFile(bridge.file,'utf8'));
  const transfer={transferId:'12345678-1234-4234-8234-123456789abc'};
  const request=async(tool:string,args:unknown={})=>{
    const result=await fetch(`http://127.0.0.1:${port}/call`,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify({tool,arguments:args}),signal:AbortSignal.timeout(5000)});
    await result.text();return result.status;
  };
  const requests:Promise<number>[]=[];
  for(const [tool,args] of [['wait_transfer',transfer],['run_command',{sessionId:'s',command:'hold'}]] as const){
    for(let i=0;i<8;i++)requests.push(request(tool,args).catch(()=>0));
    const deadline=Date.now()+3000;
    while(pending.length<requests.length){assert.ok(Date.now()<deadline);await new Promise(resolve=>setTimeout(resolve,10));}
    assert.equal(await request(tool,args),429);
    assert.equal(await request('list_sessions'),200);
    assert.equal(await request('stop_transfer',transfer),200);
  }
  for(const release of pending)release();
  assert.deepEqual(await Promise.all(requests),Array(16).fill(200));
});

test('Codex diagnostics reflect only the last reporting adapter and expose no file paths',async t=>{
  const base=path.resolve('../.build');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'codex-version-'));
  const script=path.resolve('src/main/mcp-stdio.ts'),file=path.join(root,'mcp-bridge.json');
  const bridge=new McpBridge(root,{command:process.execPath,args:[script,file],env:{}},async()=>[],async()=>{});
  const client=new Client({name:'codex-mcp-client',version:'1.0.0'});
  const transport=new StdioClientTransport({command:process.execPath,args:['--import','tsx',script,file],stderr:'pipe'});
  t.after(async()=>{await client.close();await bridge.stop();await fs.rm(root,{recursive:true,force:true});});
  await bridge.setEnabled(true);
  await callBridge(file,'bridge_status',{},new AbortController().signal);
  assert.equal(bridge.lastCodex,undefined);
  await client.connect(transport);
  assert.notEqual((await client.callTool({name:'list_sessions',arguments:{}})).isError,true);
  const observed=()=>bridge.lastCodex;
  assert.equal(observed()?.version,require('../package.json').version);
  assert.equal(observed()?.pathMatch,true);assert(!JSON.stringify(observed()).includes('codex-version-'));
  await callBridge(file,'bridge_status',{},new AbortController().signal,{version:'1.0.0',paths:'0'.repeat(64)});
  assert.equal(observed()?.version,'1.0.0');assert.equal(observed()?.pathMatch,false);
  await bridge.setEnabled(false);assert.equal(observed(),undefined);
});

test('bridge_status distinguishes matching, mismatched and legacy bridges without masking failures',async t=>{
  const base=path.resolve('test-output');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'mcp-status-'));
  const bridge=new McpBridge(root,{command:process.execPath,args:[],env:{}},async()=>assert.fail('diagnostics must not reach SSH'),async()=>{});
  t.after(async()=>{await bridge.stop();await fs.rm(root,{recursive:true,force:true});});
  const status=()=>callBridge(bridge.file,'bridge_status',{},new AbortController().signal);
  await bridge.setEnabled(true);
  const {version}=require('../package.json');
  assert.deepEqual(await status(),{connected:true,appVersion:version,adapterVersion:version,versionMatch:true});
  const response=t.mock.method(globalThis,'fetch',async()=>Response.json({value:{appVersion:'0.1.0'}}));
  assert.deepEqual(await status(),{connected:true,appVersion:'0.1.0',adapterVersion:version,versionMatch:false});
  response.mock.mockImplementation(async()=>Response.json({error:'不支持的 MCP 操作'},{status:400}));
  assert.deepEqual(await status(),{connected:true,appVersion:null,adapterVersion:version,versionMatch:null});
  response.mock.mockImplementation(async()=>Response.json({error:'MCP 访问未授权'},{status:403}));
  await assert.rejects(status(),/未授权/);
});

test('show_in_app publishes a flat transfer schema and explains removed AI views',async t=>{
  const base=path.resolve('test-output');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'mcp-show-schema-'));
  const views:unknown[]=[];
  const bridge=new McpBridge(root,{command:process.execPath,args:[],env:{}},async(_name,args)=>{views.push(args);return{requested:true,view:args};},async()=>{});
  const client=new Client({name:'show-schema-test',version:'1.0.0'});
  const transport=new StdioClientTransport({command:process.execPath,args:['--import','tsx',path.resolve('src/main/mcp-stdio.ts'),bridge.file],stderr:'pipe'});
  t.after(async()=>{await client.close();await bridge.stop();});
  await bridge.setEnabled(true);await client.connect(transport);
  const schema=(await client.listTools()).tools.find(tool=>tool.name==='show_in_app')?.inputSchema;
  assert.ok(schema);assert.equal(schema.type,'object');assert.equal(schema.additionalProperties,false);
  assert.deepEqual(Object.keys(schema.properties||{}).sort(),['kind','transferId']);
  assert.deepEqual(schema.required,['kind','transferId']);
  const id='12345678-1234-4234-8234-123456789abc';
  const transfer={kind:'transfer',transferId:id};
  assert.notEqual((await client.callTool({name:'show_in_app',arguments:transfer})).isError,true);
  assert.deepEqual(views,[transfer]);
  const descriptor=JSON.parse(await fs.readFile(bridge.file,'utf8'));
  const removed=[
    {args:{kind:'activity'},alternative:/run_command/},
    {args:{kind:'task',sessionId:'fixture',taskId:id},alternative:/read_task/},
    {args:{kind:'log',sessionId:'fixture',path:'/tmp/fixture.log'},alternative:/read_log/},
  ];
  const invalid=[{kind:'transfer'},{transferId:id},{kind:'transfer',transferId:'bad'},{...transfer,sessionId:'fixture'},{kind:'unknown'}];
  for(const {args,alternative} of [...removed,...invalid.map(args=>({args,alternative:null}))]){
    const result=await client.callTool({name:'show_in_app',arguments:args});
    assert.equal(result.isError,true,JSON.stringify(args));
    if(alternative)assert.match(JSON.stringify(result.content),alternative);
    const response=await fetch(`http://127.0.0.1:${descriptor.port}/call`,{method:'POST',headers:{authorization:'Bearer '+descriptor.token},body:JSON.stringify({tool:'show_in_app',arguments:args})});
    assert.equal(response.status,400,JSON.stringify(args));
    if(alternative)assert.match(await response.text(),alternative);
  }
  assert.deepEqual(views,[transfer],'invalid requests do not reach the application');
});

test('MCP stdio bridge authenticates locally, validates calls and revokes in-flight access',async t=>{
  const base=path.resolve('test-output');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'mcp-bridge-'));
  let cancelled=false;const calls:string[]=[];
  const bridge=new McpBridge(root,{command:process.execPath,args:[],env:{}},async(name,args,signal)=>{
    calls.push(name);
    if(name==='run_command')return new Promise(resolve=>{signal.addEventListener('abort',()=>{cancelled=true;resolve({cancelled:true});},{once:true});});
    return name==='connect'?{id:'session',connectionId:args.connectionId}:[{connectionId:'fixture',name:'Fixture'}];
  },async()=>{});
  const client=new Client({name:'isolated-test',version:'1.0.0'});
  const transport=new StdioClientTransport({command:process.execPath,args:['--import','tsx',path.resolve('src/main/mcp-stdio.ts'),bridge.file],stderr:'pipe'});
  let stderr='';transport.stderr?.on('data',data=>stderr+=data.toString());
  t.after(async()=>{await client.close();await bridge.stop();});
  await bridge.load();assert.equal(bridge.status().enabled,false);
  await client.connect(transport);
  assert.equal(client.getInstructions(),GOOESHELL_MCP_INSTRUCTIONS,'the MCP initialize handshake supplies the full guide');
  const tools=(await client.listTools()).tools;
  assert.deepEqual(tools.map(tool=>tool.name),['list_connections','list_sessions','list_connection_options','create_connection','connect','run_command','run_commands','start_task','list_tasks','read_task','wait_task','stop_task','read_log','read_remote_text','write_remote_text','edit_remote_text','transfer_file','transfer_between_servers','list_transfers','read_transfer','wait_transfer','pause_transfer','stop_transfer','stop_transfers','show_in_app','bridge_status']);
  for(const name of ['run_commands','pause_transfer','stop_transfers']){
    assert.equal(tools.find(tool=>tool.name===name)?.annotations?.readOnlyHint,false,name);
    assert.ok(GOOESHELL_MCP_INSTRUCTIONS.includes(name),name);
  }
  for(const name of ['list_tasks','list_transfers','wait_task','wait_transfer','bridge_status']){
    assert.equal(tools.find(tool=>tool.name===name)?.annotations?.readOnlyHint,true,name);
    assert.ok(GOOESHELL_MCP_INSTRUCTIONS.includes(name),name);
  }
  assert.match(GOOESHELL_MCP_INSTRUCTIONS,/read_task/);
  assert.match(GOOESHELL_MCP_INSTRUCTIONS,/read_log/);
  assert.match(GOOESHELL_MCP_INSTRUCTIONS,/show_in_app.*kind=transfer/);
  assert.doesNotMatch(GOOESHELL_MCP_INSTRUCTIONS,/kind=(activity|log|task)/);
  for(const name of ['run_command','start_task','read_log'])assert.doesNotMatch(tools.find(tool=>tool.name===name)?.description||'',/show_in_app/);
  assert.match(tools.find(tool=>tool.name==='show_in_app')?.description||'',/transferId/);
  assert.equal((await client.callTool({name:'list_connections',arguments:{}})).isError,true,'disabled bridge cannot be used');
  await bridge.setEnabled(true);
  const descriptor=JSON.parse(await fs.readFile(bridge.file,'utf8')),url=`http://127.0.0.1:${descriptor.port}/call`;
  const request=(body:unknown,headers:Record<string,string>={})=>fetch(url,{method:'POST',headers:{authorization:'Bearer '+descriptor.token,...headers},body:JSON.stringify(body)});
  assert.equal((await request({tool:'list_connections',arguments:{}},{authorization:'Bearer wrong'})).status,403);
  assert.equal((await request({tool:'list_connections',arguments:{}},{origin:'https://untrusted.invalid'})).status,403);
  const hostStatus=await new Promise(resolve=>{const call=httpRequest(url,{method:'POST',headers:{authorization:'Bearer '+descriptor.token,host:'other.invalid'}},response=>{response.resume();resolve(response.statusCode);});call.end(JSON.stringify({tool:'list_connections',arguments:{}}));});
  assert.equal(hostStatus,403);
  assert.equal((await request({tool:'__proto__',arguments:{}})).status,400);
  assert.equal((await request({tool:'connect',arguments:{connectionId:'fixture',password:'must-not-be-accepted'}})).status,400);
  assert.equal((await request({tool:'create_connection',arguments:{host:'fixture.invalid',username:'test',password:'must-not-be-accepted'}})).status,400);
  assert.equal((await request({tool:'start_task',arguments:{sessionId:'fixture',command:'true',password:'must-not-be-accepted'}})).status,400);
  assert.equal((await request({tool:'read_task',arguments:{sessionId:'fixture',taskId:'bad; kill-server'}})).status,400);
  const transferId='12345678-1234-4234-8234-123456789abc';
  for(const [tool,args] of [
    ['list_tasks',{}],['list_tasks',{sessionId:'fixture',command:'echo'}],['list_transfers',{sessionId:''}],
    ['transfer_file',{sessionId:'fixture',direction:'upload',source:path.resolve('a'),destinationDir:'/b',origin:'manual'}],
    ['transfer_file',{sessionId:'fixture',direction:'upload',source:'relative',destinationDir:'/b'}],
    ['transfer_file',{sessionId:'fixture',direction:'download',source:['/a','/./a'],destinationDir:root}],
    ['transfer_between_servers',{sessionId:'fixture',targetSessionId:'other',source:'/a',destinationDir:'/b',origin:'manual'}],
    ['wait_transfer',{transferId:'bad'}],['wait_transfer',{transferId,timeoutMs:99}],['wait_transfer',{transferId,timeoutMs:50001}],
  ])assert.equal((await request({tool,arguments:args})).status,400);
  assert.equal((await request({tool:'show_in_app',arguments:{kind:'log',sessionId:'fixture',path:'relative'}})).status,400);
  assert.equal((await request({tool:'connect',arguments:{connectionId:'fixture',hostKeyPolicy:'unsafe'}})).status,400);
  const duplicate=await client.callTool({name:'transfer_file',arguments:{sessionId:'fixture',direction:'download',source:['/a','/./a'],destinationDir:root}});
  assert.equal(duplicate.isError,true);assert.match(JSON.stringify(duplicate.content),/重复/);
  assert.equal(calls.length,0,'untrusted and invalid requests never reach connection logic');
  const listed=await client.callTool({name:'list_connections',arguments:{}});
  assert.equal(listed.isError,undefined);assert.match(JSON.stringify(listed),/Fixture/);
  assert.equal((await client.callTool({name:'connect',arguments:{connectionId:'fixture'}})).isError,undefined);
  const saved=await request({tool:'connect',arguments:{connectionId:'fixture',hostKeyPolicy:'save'}});assert.equal(saved.status,200);
  assert.equal((await client.callTool({name:'run_command',arguments:{sessionId:'session',command:'x',timeoutMs:999999}})).isError,true);
  const pending=client.callTool({name:'run_command',arguments:{sessionId:'session',command:'pending'}});
  const end=Date.now()+5000;while(!calls.includes('run_command')){assert.ok(Date.now()<end);await new Promise(resolve=>setTimeout(resolve,10));}
  await fs.writeFile(bridge.file,JSON.stringify({...descriptor,port:1}));await bridge.refreshStatus();
  assert.equal(cancelled,false,'descriptor repair does not cancel an in-flight command');
  assert.equal(calls.filter(name=>name==='run_command').length,1,'repair never repeats the command');
  await bridge.setEnabled(false);assert.equal((await pending).isError,true);assert.equal(cancelled,true);
  assert.deepEqual(JSON.parse(await fs.readFile(bridge.file,'utf8')),{enabled:false});
  await bridge.setEnabled(true);assert.notEqual(JSON.parse(await fs.readFile(bridge.file,'utf8')).token,descriptor.token);
  assert.equal((await client.callTool({name:'list_connections',arguments:{}})).isError,undefined,'client follows refreshed connection metadata');
  assert.equal(stderr,'');
});

test('enabled MCP bridge repairs stale or missing descriptors without changing live access',async t=>{
  const base=path.resolve('test-output');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'mcp-repair-'));
  const bridge=new McpBridge(root,{command:process.execPath,args:[],env:{}},async()=>['live-session'],async()=>{});
  t.after(()=>bridge.stop());
  await bridge.setEnabled(true);
  const original=JSON.parse(await fs.readFile(bridge.file,'utf8'));
  await fs.writeFile(bridge.file,JSON.stringify({...original,port:1,token:'0'.repeat(64)}));
  await bridge.refreshStatus();
  assert.deepEqual(JSON.parse(await fs.readFile(bridge.file,'utf8')),original);
  await fs.unlink(bridge.file);await bridge.setEnabled(true);
  assert.deepEqual(JSON.parse(await fs.readFile(bridge.file,'utf8')),original,'enabling an existing bridge repairs a deleted descriptor');
  await fs.writeFile(bridge.file,'{broken');
  // A transient Windows sharing violation can delay repair until the next 5s check.
  const deadline=Date.now()+14000;
  while(await fs.readFile(bridge.file,'utf8')==='{broken'){
    assert.ok(Date.now()<deadline,'background check must repair the descriptor without opening settings');
    await new Promise(resolve=>setTimeout(resolve,200));
  }
  assert.deepEqual(JSON.parse(await fs.readFile(bridge.file,'utf8')),original);
  const response=await fetch(`http://127.0.0.1:${original.port}/call`,{method:'POST',headers:{authorization:'Bearer '+original.token},body:JSON.stringify({tool:'list_sessions',arguments:{}})});
  assert.deepEqual(await response.json(),{value:['live-session']});
  await bridge.setEnabled(false);await bridge.refreshStatus();
  assert.deepEqual(JSON.parse(await fs.readFile(bridge.file,'utf8')),{enabled:false},'refresh must not turn a disabled bridge back on');
});

test('MCP client follows application restarts and explains unreachable bridge endpoints',async t=>{
  const base=path.resolve('test-output');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'mcp-restart-'));
  const bridge=new McpBridge(root,{command:process.execPath,args:[],env:{}},async()=>['before-restart'],async()=>{});
  const restarted=new McpBridge(root,{command:process.execPath,args:[],env:{}},async()=>['after-restart'],async()=>{});
  const client=new Client({name:'restart-test',version:'1.0.0'});
  const transport=new StdioClientTransport({command:process.execPath,args:['--import','tsx',path.resolve('src/main/mcp-stdio.ts'),bridge.file],stderr:'pipe'});
  t.after(async()=>{await client.close();await bridge.stop();await restarted.stop();});
  await bridge.setEnabled(true);const old=JSON.parse(await fs.readFile(bridge.file,'utf8'));
  await client.connect(transport);
  assert.match(JSON.stringify(await client.callTool({name:'list_sessions',arguments:{}})),/before-restart/);
  await bridge.stop();await restarted.load();
  const current=JSON.parse(await fs.readFile(bridge.file,'utf8'));assert.notEqual(current.token,old.token);
  assert.match(JSON.stringify(await client.callTool({name:'list_sessions',arguments:{}})),/after-restart/);
  const revoked=await fetch(`http://127.0.0.1:${current.port}/call`,{method:'POST',headers:{authorization:'Bearer '+old.token},body:'{}'});
  assert.equal(revoked.status,403,'restart revokes the previous token');
  await restarted.stop();
  const reservation=createServer();await new Promise<void>(resolve=>reservation.listen(0,'127.0.0.1',resolve));
  const port=(reservation.address() as {port:number}).port;await new Promise<void>(resolve=>reservation.close(()=>resolve()));
  await fs.writeFile(bridge.file,JSON.stringify({...current,port}));
  const failed=await client.callTool({name:'list_sessions',arguments:{}});
  assert.equal(failed.isError,true);assert.match(JSON.stringify(failed),/无法连接 GooeShell MCP 桥接/);
  assert.match(JSON.stringify(failed),/连接被拒绝/);
  assert.match(JSON.stringify(failed),new RegExp(String(port)));assert.ok(!JSON.stringify(failed).includes(current.token));
});

test('MCP client explains connect timeouts and access errors without exposing transport details',async t=>{
  const base=path.resolve('test-output');await fs.mkdir(base,{recursive:true});
  const root=await fs.mkdtemp(path.join(base,'mcp-client-error-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const file=path.join(root,'mcp-bridge.json');
  await fs.writeFile(file,JSON.stringify({enabled:true,port:12345,token:'a'.repeat(64)}));
  for(const [code,reason] of [['UND_ERR_CONNECT_TIMEOUT','连接超时'],['ETIMEDOUT','连接超时'],['EACCES','访问被拒绝'],['EPERM','访问被拒绝']]){
    const mock=t.mock.method(globalThis,'fetch',async()=>{
      throw new TypeError('fetch failed',{cause:Object.assign(new Error('private transport details'),{code})});
    });
    await assert.rejects(callBridge(file,'list_sessions',{},new AbortController().signal),(error:Error)=>{
      assert.ok(error.message.includes(reason));
      assert.match(error.message,/本机端口 12345/);
      assert.doesNotMatch(error.message,/private transport details|a{64}/);
      return true;
    });
    mock.mock.restore();
  }
});
