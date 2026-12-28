const {app,BrowserWindow,safeStorage,clipboard}=require('electron');
const {promises:fs,mkdirSync}=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {generateKeyPairSync,randomUUID}=require('node:crypto');
const {spawn,execFileSync}=require('node:child_process');
const {Server}=require('ssh2');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
const artifacts=process.env.GOOESHELL_MCP_MAIN_ARTIFACTS;
if(!artifacts||!path.isAbsolute(artifacts)||!path.basename(artifacts).startsWith('mcp-main-'))throw new Error('Isolated MCP fixture directory required');
const userData=path.join(artifacts,'user-data');mkdirSync(userData,{recursive:true});app.setPath('userData',userData);
// Replace only this process's keyring and clipboard functions; never read real credentials.
safeStorage.isEncryptionAvailable=()=>false;safeStorage.isAsyncEncryptionAvailable=async()=>false;
let copied='';clipboard.writeText=text=>{copied=text;};
const report={success:false,checks:{},errors:[]},peers=new Set(),children=new Set(),commands=[];
let window,client,transport,survivor,fallbackSurvivor,foreground='',authentications=0,shells=0,lastInput='',holdAuth=false,heldAuth=false,forceFallback=false,phase='startup';
const progress=setInterval(()=>{void fs.writeFile(path.join(artifacts,'progress.json'),JSON.stringify({phase,lastScript:report.lastScript,window:!!window}));},1000);progress.unref();
process.on('unhandledRejection',error=>{report.errors.push(String(error));void fs.writeFile(path.join(artifacts,'unexpected-error.json'),JSON.stringify(report));});
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const until=async(check,label)=>{const deadline=Date.now()+10000;while(!await check()){if(Date.now()>deadline)throw new Error('Timeout: '+label);await delay(20);}};
const evaluate=async code=>{try{return await window.webContents.executeJavaScript(code);}catch(error){report.lastScript=code;throw error;}};
const call=(method,...args)=>evaluate(`window.gooeshell[${JSON.stringify(method)}](...${JSON.stringify(args)})`);
const linux=(program,args)=>process.platform==='win32'?{program:'wsl.exe',args:['--exec',program,...args]}:{program,args};
const linuxSync=(program,args)=>{const run=linux(program,args);return execFileSync(run.program,run.args,{encoding:'utf8',timeout:10000,windowsHide:true});};
const temporaryRoot=process.platform==='darwin'?'/private/tmp':'/tmp';
let realShell=false,linuxRoot=temporaryRoot+'/gooeshell-mcp-'+randomUUID(),tmux=false;
try{realShell=linuxSync('/bin/sh',['-c','printf SHELL_READY'])==='SHELL_READY';}catch{}
if(realShell){
  const sudo=`#!/bin/sh
if [ "$1" = '-S' ]; then
  shift; [ "$1" = '-p' ] && shift 2
  if [ ! -f "$MCP_FIXTURE_ROOT/cached" ]; then
    IFS= read -r secret
    case "$secret" in fixture-secret|fixture-sudo-secret) ;; *) printf 'Denied\\n' >&2; exit 1;; esac
  fi
elif [ "$1" = '-n' ]; then
  shift; [ -f "$MCP_FIXTURE_ROOT/cached" ] || exit 1
fi
[ "$1" = '--' ] && shift
exec "$@"
`;
  linuxSync('/usr/bin/env',['python3','-c','import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.mkdir(mode=0o700); (p/"bin").mkdir(); f=p/"bin"/"sudo"; f.write_text(sys.argv[2]); f.chmod(0o700); (p/"dir\u0027s 中文").mkdir()',linuxRoot,sudo]);
  const pythonPath=linuxSync('/bin/sh',['-c','command -v python3']).trim();
  linuxSync('/usr/bin/env',['python3','-c','import pathlib,sys; p=pathlib.Path(sys.argv[1]); (p/"fallback-bin").mkdir(); (p/"home").mkdir(mode=0o700); (p/"fallback-bin"/"python3").symlink_to(sys.argv[2]); (p/"fallback-bin"/"sudo").symlink_to(p/"bin"/"sudo")',linuxRoot,pythonPath]);
  try{tmux=linuxSync('/bin/sh',['-c','command -v tmux']).trim().length>0;}catch{}
  if(tmux){
    const executable=linuxSync('/bin/sh',['-c','command -v tmux']).trim();
    const wrapper='#!/bin/sh\nexec '+JSON.stringify(executable)+' -S "$MCP_FIXTURE_ROOT/tasks.sock" "$@"\n';
    linuxSync('/usr/bin/env',['python3','-c','import pathlib,sys; f=pathlib.Path(sys.argv[1])/"bin"/"tmux"; f.write_text(sys.argv[2]); f.chmod(0o700)',linuxRoot,wrapper]);
  }
}
report.realShell=realShell;report.tmuxAvailable=tmux;
const key=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs1',format:'pem'});
const server=new Server({hostKeys:[key]},peer=>{
  peers.add(peer);peer.on('close',()=>peers.delete(peer));peer.on('error',()=>{});
  peer.on('authentication',context=>{if(context.method!=='password')return context.reject();authentications++;if(holdAuth){heldAuth=true;return;}context.username==='fixture-user'&&context.password==='fixture-secret'?context.accept():context.reject();});
  peer.on('ready',()=>peer.on('session',accept=>{
    const session=accept();session.on('pty',accept=>accept?.());session.on('window-change',accept=>accept?.());
    session.on('shell',accept=>{shells++;const stream=accept();stream.write('FIXTURE>');stream.on('data',bytes=>foreground+=bytes.toString());});
    session.on('exec',(accept,_reject,info)=>{
      commands.push(info.command);const sudo=info.command.startsWith('sudo ');if(sudo)lastInput='';const stream=accept();stream.on('data',bytes=>{if(sudo)lastInput+=bytes.toString();});
      if(info.command.includes('AI_STREAM_TEST'))stream.on('end',()=>{stream.write('AI_STREAM_FIRST');setTimeout(()=>{if(!stream.destroyed){stream.write('_END');stream.exit(0);stream.end();}},1200);});
      else if(realShell){
        const run=linux('/usr/bin/env',[`MCP_FIXTURE_ROOT=${linuxRoot}`,`HOME=${linuxRoot}/home`,...(forceFallback?[`PATH=${linuxRoot}/fallback-bin`]:[`PATH=${linuxRoot}/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`]),'/bin/sh','-c',info.command]);
        const child=spawn(run.program,run.args,{windowsHide:true,stdio:['pipe','pipe','pipe']});children.add(child);
        child.stdin.on('error',()=>{});stream.pipe(child.stdin);child.stdout.on('data',bytes=>stream.write(bytes));child.stderr.on('data',bytes=>stream.stderr.write(bytes));
        stream.on('close',()=>{if(child.exitCode===null)child.kill();});child.on('error',error=>{stream.stderr.write(error.message);stream.exit(1);stream.end();});
        child.on('close',code=>{children.delete(child);if(!stream.destroyed){stream.exit(code??1);stream.end();}});
      }else stream.on('end',()=>{stream.write(info.command.includes('MCP_中文')?'MCP_中文\n':'OK\n');stream.stderr.write('stderr\n');stream.exit(info.command.includes('MCP_中文')?7:0);stream.end();});
    });
  }));
});
async function tool(name,args={}){const result=await client.callTool({name,arguments:args});if(result.isError)throw new Error(result.content[0].text);return JSON.parse(result.content[0].text);}
async function run(){
  await until(()=>evaluate('Boolean(window.gooeshell && document.querySelector(".connection-home"))'),'home');
  phase='MCP settings and copied configuration';
  assert.equal((await call('mcpStatus')).enabled,false);
  await evaluate(`document.querySelector('.titlebar [aria-label="设置"]').click()`);
  phase='MCP settings tab';
  await until(()=>evaluate('Boolean(document.querySelector(".settings-tabs"))'),'settings');
  await evaluate(`[...document.querySelectorAll('.settings-tabs button')].find(button=>button.textContent==='AI 与 MCP').click()`);
  await until(()=>evaluate('Boolean(document.querySelector("#mcp-config"))'),'MCP page');
  phase='MCP settings switch';
  assert.equal(await evaluate(`document.querySelector('[aria-label="启用本机 MCP 桥接"]').getAttribute('aria-checked')`),'false');
  await evaluate(`document.querySelector('[aria-label="启用本机 MCP 桥接"]').click()`);
  await until(async()=>await evaluate(`document.querySelector('[aria-label="启用本机 MCP 桥接"]').getAttribute('aria-checked')`)==='true','enabled');
  phase='MCP settings copy';
  await evaluate(`[...document.querySelectorAll('button')].find(button=>button.textContent==='复制 Codex 配置').click()`);
  await until(()=>copied.includes('[mcp_servers.gooeshell]'),'Codex configuration');
  assert(copied.includes('ELECTRON_RUN_AS_NODE'));assert(!copied.includes('Bearer'));
  await evaluate(`[...document.querySelectorAll('button')].find(button=>button.textContent==='复制 AI 使用指引').click()`);
  await until(()=>copied.includes('GooeShell MCP 使用指引'),'AI guide copied');
  assert.equal(copied,require('../../dist-main/shared/mcp-instructions.js').GOOESHELL_MCP_INSTRUCTIONS);assert(!copied.includes('fixture-secret'));
  const image=await Promise.race([window.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true}).catch(error=>{if(String(error).includes('UnknownVizError')){report.screenshotError=String(error);return null;}throw error;}),delay(2000)]);
  if(image)await fs.writeFile(path.join(artifacts,'settings.png'),image.toPNG());
  await evaluate(`[...document.querySelectorAll('.settings-dialog .modal-footer button')].find(button=>button.textContent==='关闭').click()`);
  report.checks.settingsAndConfig=true;
  await evaluate(`window.aiPanelEvents=[];
    window.gooeshell.onEvent(event=>{
      if(event.type==='hostKey')window.gooeshell.confirmHostKey(event.requestId,'save');
      if(['aiActivity','aiOutput','aiShow'].includes(event.type))window.aiPanelEvents.push(event.type);
    });true`);
  const identity=await call('saveLoginIdentity',{name:'Fixture identity',username:'fixture-user',password:'fixture-secret',remember:'session'});
  const profile={id:'mcp-fixture',name:'MCP fixture',host:'127.0.0.1',port:server.address().port,username:'ignored',auth:'password',loginIdentityId:identity.id,rememberHost:true,encoding:'utf8'};
  await call('saveConnection',{profile,favorite:true,credentials:{remember:'session',sudoUsesLogin:true}});
  const foregroundSession=await call('connect',{profile,attemptId:'foreground'});
  await evaluate(`window.gooeshell.terminalResize(${JSON.stringify(foregroundSession.id)},80,24);true`);
  const config=(await call('mcpStatus')).config;
  transport=new StdioClientTransport({...config,env:{...config.env},stderr:'pipe'});
  let stderr='';transport.stderr.on('data',bytes=>stderr+=bytes.toString());
  client=new Client({name:'gooeshell-packaged-fixture',version:'1.0.0'});await client.connect(transport);
  const version=client.getServerVersion().version;
  assert.deepEqual(await tool('bridge_status'),{connected:true,appVersion:version,adapterVersion:version,versionMatch:true});
  report.checks.bridgeStatus=true;
  assert.equal(client.getInstructions(),copied,'copied guide must match the initialized MCP instructions');report.checks.aiUsageGuide=true;
  phase='create a saved connection without connecting';
  await call('saveGroup',{id:'mcp-group',name:'MCP 测试组',icon:'folder',order:0});
  const choices=await tool('list_connection_options');assert(choices.groups.some(item=>item.id==='mcp-group'));assert(choices.identities.some(item=>item.id===identity.id&&item.username==='fixture-user'&&item.hasPassword));assert(!JSON.stringify(choices).includes('fixture-secret'));
  const callsBeforeCreate=authentications;
  const hidden=await tool('create_connection',{name:'MCP 隐藏连接',host:'mcp-hidden.invalid',loginIdentityId:identity.id});
  assert.equal(hidden.created,true);assert.equal(await evaluate(`document.querySelector('#server-sidebar')?.innerText.includes('MCP 隐藏连接')`),false);
  const created=await tool('create_connection',{name:'MCP 新连接',host:'mcp-created.invalid',loginIdentityId:identity.id,groupId:'mcp-group',favorite:true});
  assert.equal(created.created,true);assert.equal(created.username,'fixture-user');assert.equal(authentications,callsBeforeCreate);
  await until(()=>evaluate(`document.querySelector('#server-sidebar')?.innerText.includes('MCP 新连接')`),'new connection in sidebar');
  assert.equal(await evaluate(`document.querySelector('#server-sidebar')?.innerText.includes('MCP 隐藏连接')`),false,'AI-created connections remain out of the sidebar after refresh');
  const again=await tool('create_connection',{name:'不应覆盖',host:'mcp-created.invalid',loginIdentityId:identity.id});assert.equal(again.created,false);assert.equal(again.connectionId,created.connectionId);assert.equal(again.name,'MCP 新连接');
  assert.equal((await client.callTool({name:'create_connection',arguments:{host:'bad.invalid',username:'test',password:'never-accept'}})).isError,true);
  await call('saveGroup',{id:'mcp-group-two',name:'MCP 第二组',icon:'folder',order:1});
  await call('moveConnections',{ids:[created.connectionId],groupId:'mcp-group-two'});
  assert.equal((await call('connections')).profiles.find(item=>item.id===created.connectionId).groupId,'mcp-group-two');
  await call('moveConnectionGroup',{id:'mcp-group-two',beforeId:'mcp-group'});
  assert.equal((await call('connections')).groups[0].id,'mcp-group-two');
  await call('moveConnections',{ids:[created.connectionId],groupId:'mcp-group'});
  report.checks.sidebarStorageMoves=true;
  report.checks.createConnection=true;
  phase='stored identity and existing SSH transport reuse';
  const connections=await tool('list_connections');assert.equal(connections[0].identityName,'Fixture identity');assert(!JSON.stringify(connections).includes('fixture-secret'));
  const reused=await tool('connect',{connectionId:profile.id});assert.equal(reused.id,foregroundSession.id);assert.equal(reused.reused,true);assert.equal(authentications,1);
  const sessions=await tool('list_sessions');assert.equal(sessions[0].source,'terminal');
  const descriptor=JSON.parse(await fs.readFile(config.args[1],'utf8'));
  await fs.writeFile(config.args[1],JSON.stringify({...descriptor,port:1}));
  await call('mcpStatus');
  assert.deepEqual(JSON.parse(await fs.readFile(config.args[1],'utf8')),descriptor);
  assert.equal((await tool('list_sessions'))[0].id,foregroundSession.id);
  assert.equal(authentications,1,'descriptor repair keeps the foreground SSH transport');
  report.checks.descriptorRecovery=true;
  const result=await tool('run_command',{sessionId:reused.id,command:"printf 'MCP_中文\\n'; printf 'stderr\\n' >&2; exit 7"});
  assert.equal(result.stdout,'MCP_中文\n');assert.equal(result.stderr,'stderr\n');assert.equal(result.exitCode,7);assert.equal(foreground,'');assert.equal(authentications,1);
  const batch=await tool('run_commands',{sessionIds:[reused.id,'missing-fixture'],command:"printf 'MCP_中文\\n'; printf 'stderr\\n' >&2; exit 7"});
  assert.equal(batch.results[0].sessionId,reused.id);assert.equal(batch.results[0].exitCode,7);
  assert.equal(batch.results[0].stdout,'MCP_中文\n');assert.match(batch.results[1].error,/会话已断开/);
  assert.equal(authentications,1);report.checks.batchCommands=true;
  phase='command output is returned directly without opening an AI activity panel';
  const streaming=await tool('run_command',{sessionId:reused.id,command:'AI_STREAM_TEST'});
  assert.equal(streaming.stdout,'AI_STREAM_FIRST_END');assert.equal(streaming.exitCode,0);
  assert.equal(await evaluate(`document.querySelector('.ai-activity, .ai-watch, .titlebar [aria-label*="AI 活动"]')===null`),true);
  assert.equal(await evaluate(`[...document.querySelectorAll('.titlebar button')].some(button=>button.textContent.trim()==='AI')`),false);
  assert.equal(await evaluate(`typeof window.gooeshell.readAiView`),'undefined');
  assert.equal(foreground,'','MCP commands must not type into the user terminal');
  report.checks.identityAndTransportReuse=true;report.checks.foregroundPreserved=true;
  phase='managed sudo password';
  await tool('run_command',{sessionId:reused.id,command:'printf SUDO_OK',sudo:true});assert.equal(lastInput,'fixture-secret\n');
  await call('saveCredentials',{profile,credentials:{remember:'session',sudoUsesLogin:false,sudoPassword:'fixture-sudo-secret'}});
  await tool('run_command',{sessionId:reused.id,command:'printf SUDO_OK',sudo:true});assert.equal(lastInput,'fixture-sudo-secret\n');
  for(const secret of ['fixture-secret','fixture-sudo-secret'])assert(!commands.join('\n').includes(secret));
  report.checks.managedSudo=true;
  if(realShell){
    const cwd=await tool('run_command',{sessionId:reused.id,cwd:linuxRoot+"/dir's 中文",command:'pwd'});assert.equal(cwd.stdout.trim(),linuxRoot+"/dir's 中文");
    await tool('run_command',{sessionId:reused.id,command:`touch '${linuxRoot}/cached'`});
    const cached=await tool('run_command',{sessionId:reused.id,command:'cat',sudo:true});assert.equal(cached.stdout,'','cached sudo must not expose an unread password to the command');
    report.checks.realShellCwdAndCachedSudo=true;
    phase='read appended log data directly with the MCP cursor';
    const logRequest={sessionId:reused.id,path:linuxRoot+'/follow.log'};
    await tool('run_command',{sessionId:reused.id,command:`printf 'first log\\n中文 log\\n' > '${logRequest.path}'`});
    const log=await tool('read_log',{...logRequest,maxBytes:6});assert.equal(log.output,'first ');
    const logRest=await tool('read_log',{...logRequest,offset:log.nextOffset,cursor:log.cursor});
    assert.equal(logRest.output,'log\n中文 log\n');assert.equal(logRest.reset,false);
    await tool('run_command',{sessionId:reused.id,command:`echo NEW_LOG_LINE >> '${logRequest.path}'`});
    const appended=await tool('read_log',{...logRequest,offset:logRest.nextOffset,cursor:logRest.cursor});
    assert.equal(appended.output,'NEW_LOG_LINE\n');assert.equal(appended.reset,false);
    report.checks.incrementalLog=true;
  }
  if(realShell){
    phase='fallback without tmux';forceFallback=true;
    linuxSync('/bin/rm',['-f',linuxRoot+'/cached']);
    const finished=async task=>{let value=task;await until(async()=>{value=await tool('read_task',{sessionId:reused.id,taskId:task.taskId});return value.state==='exited';},'fallback completion');return value;};
    const ok=await finished(await tool('start_task',{sessionId:reused.id,command:"printf 'FALLBACK_中文\\n'; exit 0",cwd:linuxRoot+"/dir's 中文"}));
    assert.equal(ok.backend,'process');assert.equal(ok.exitCode,0);assert.match(ok.output,/FALLBACK_中文/);assert.match(ok.logPath,/\.gooeshell\/tasks\//);
    const failed=await finished(await tool('start_task',{sessionId:reused.id,command:"printf 'FALLBACK_ERROR\\n' >&2; exit 7"}));assert.equal(failed.exitCode,7);assert.match(failed.output,/FALLBACK_ERROR/);
    const waited=await tool('wait_task',{sessionId:reused.id,taskId:failed.taskId,timeoutMs:5000});
    assert.equal(waited.timedOut,false);assert.equal(waited.exitCode,7);assert.equal(waited.backend,'process');
    const running=await tool('start_task',{sessionId:reused.id,command:"printf 'FALLBACK_LIVE\\n'; /bin/sleep 30"});assert.equal(running.backend,'process');
    await until(async()=>{
      const live=await tool('read_task',{sessionId:reused.id,taskId:running.taskId});
      return live.state==='running'&&live.output?.includes('FALLBACK_LIVE');
    },'live fallback task output');
    const processes=await tool('list_tasks',{sessionId:reused.id});
    assert.ok(processes.tasks.some(item=>item.taskId===running.taskId&&item.state==='running'&&item.backend==='process'));
    assert.doesNotMatch(JSON.stringify(processes),/FALLBACK_LIVE|fixture-secret/);
    const stopped=await tool('stop_task',{sessionId:reused.id,taskId:running.taskId});assert.equal(stopped.state,'exited');assert.equal(stopped.exitCode,143);
    const privileged=await finished(await tool('start_task',{sessionId:reused.id,command:'printf FALLBACK_SUDO_OK',sudo:true}));assert.equal(privileged.exitCode,0);assert.match(privileged.output,/FALLBACK_SUDO_OK/);
    const elevated=await tool('start_task',{sessionId:reused.id,command:'/bin/sleep 30',sudo:true});const elevatedStop=await tool('stop_task',{sessionId:reused.id,taskId:elevated.taskId});assert.equal(elevatedStop.exitCode,143);
    await call('saveCredentials',{profile,credentials:{remember:'session',sudoUsesLogin:false,sudoPassword:'fixture-wrong-secret'}});
    const denied=await finished(await tool('start_task',{sessionId:reused.id,command:'printf MUST_NOT_RUN',sudo:true}));assert.equal(denied.exitCode,1);assert.match(denied.output,/Denied/);assert(!denied.output.includes('fixture-wrong-secret'));
    await call('saveCredentials',{profile,credentials:{remember:'session',sudoUsesLogin:false,sudoPassword:'fixture-sudo-secret'}});
    linuxSync('/usr/bin/env',['python3','-c','import pathlib,sys; p=pathlib.Path(sys.argv[1]); s=sys.argv[2].encode(); assert all(s not in f.read_bytes() for f in p.rglob("*") if f.is_file())',linuxRoot+'/home/.gooeshell/tasks','fixture-sudo-secret']);
    assert(!commands.join('\n').includes('fixture-sudo-secret'));assert.equal(foreground,'');
    fallbackSurvivor=await tool('start_task',{sessionId:reused.id,command:'/bin/sleep 2; printf FALLBACK_SURVIVED'});
    forceFallback=false;report.checks.noTmuxManagedTasks=true;
  }
  if(tmux){
    phase='parallel tmux panes and detached log inspection';
    const prefix=`tmux -S '${linuxRoot}/tmux.sock'`;
    await tool('run_command',{sessionId:reused.id,command:`${prefix} -f /dev/null new-session -d -s gooeshell -x 100 -y 30 /bin/sh`});
    const first=(await tool('run_command',{sessionId:reused.id,command:`${prefix} display-message -p -t gooeshell:0 '#{pane_id}'`})).stdout.trim();
    const second=(await tool('run_command',{sessionId:reused.id,command:`${prefix} split-window -d -P -F '#{pane_id}' -t '${first}' /bin/sh`})).stdout.trim();
    assert.match(first,/^%\d+$/);assert.match(second,/^%\d+$/);assert.notEqual(first,second);
    for(const [pane,text] of [[first,'TASK_A_中文'],[second,'TASK_B_中文']])await tool('run_command',{sessionId:reused.id,command:`${prefix} send-keys -t '${pane}' -l "printf '${text}\\n'"; ${prefix} send-keys -t '${pane}' Enter`});
    await until(async()=>{
      const captures=await Promise.all([first,second].map(pane=>tool('run_command',{sessionId:reused.id,command:`${prefix} capture-pane -p -t '${pane}'`})));
      return captures[0].stdout.includes('TASK_A_中文')&&captures[1].stdout.includes('TASK_B_中文');
    },'both task logs');
    report.checks.realTmuxParallelPanes=true;
    phase='managed background tasks, actual exit status and private sudo input';
    const finished=async task=>{let result=task;await until(async()=>{result=await tool('read_task',{sessionId:reused.id,taskId:task.taskId});return result.state==='exited';},'background completion');return result;};
    const zero=await finished(await tool('start_task',{sessionId:reused.id,command:"printf 'TASK_中文\\n'; exit 0",cwd:linuxRoot+"/dir's 中文"}));
    assert.equal(zero.exitCode,0);assert.match(zero.output,/TASK_中文/);assert.equal(zero.signal,null);
    const nonzero=await finished(await tool('start_task',{sessionId:reused.id,command:"printf 'EXPECTED_ERROR\\n' >&2; exit 7"}));assert.equal(nonzero.exitCode,7);assert.match(nonzero.output,/EXPECTED_ERROR/);
    const verbose=await finished(await tool('start_task',{sessionId:reused.id,command:`python3 -c 'for i in range(700): print("x"*120)'; printf 'LAST_ERROR_中文\\n'; exit 7`}));
    const tail=await tool('read_task',{sessionId:reused.id,taskId:verbose.taskId,tailLines:1000});
    assert.equal(tail.exitCode,7);assert.equal(tail.truncated,true);assert.ok(tail.output.endsWith('LAST_ERROR_中文'));
    report.checks.tmuxOutputTail=true;
    const parallel=await Promise.all([0,7].map(code=>tool('start_task',{sessionId:reused.id,command:`printf PARALLEL_${code}; exit ${code}`})));
    assert.notEqual(parallel[0].paneId,parallel[1].paneId);assert.deepEqual((await Promise.all(parallel.map(finished))).map(task=>task.exitCode),[0,7]);
    const running=await tool('start_task',{sessionId:reused.id,command:'sleep 30'});assert.equal(running.state,'running');assert.equal(running.exitCode,null);
    const runningStatus=await tool('read_task',{sessionId:reused.id,taskId:running.taskId});
    assert.equal(runningStatus.state,'running');assert.equal(runningStatus.exitCode,null);
    const signaled=await tool('stop_task',{sessionId:reused.id,taskId:running.taskId});assert.equal(signaled.state,'exited');assert.equal(signaled.exitCode,143,'terminated task preserves the shell status instead of inventing success');
    const afterStop=await tool('read_task',{sessionId:reused.id,taskId:running.taskId});
    assert.equal(afterStop.state,'exited');assert.equal(afterStop.exitCode,143);
    report.checks.liveTask=true;
    await tool('run_command',{sessionId:reused.id,command:`rm -f '${linuxRoot}/cached'`});
    const privileged=await finished(await tool('start_task',{sessionId:reused.id,command:'printf PRIVATE_PIPE_SUDO_OK',sudo:true}));assert.equal(privileged.exitCode,0);assert.match(privileged.output,/PRIVATE_PIPE_SUDO_OK/);
    await tool('run_command',{sessionId:reused.id,command:`touch '${linuxRoot}/cached'`});
    const unread=await finished(await tool('start_task',{sessionId:reused.id,command:'cat',sudo:true}));assert.equal(unread.exitCode,0);assert.equal(unread.output.replace(/Pane is dead[^\n]*/g,'').trim(),'','cached sudo must not expose its unread password to the pane command');
    await tool('run_command',{sessionId:reused.id,command:`rm -f '${linuxRoot}/cached'`});
    await call('saveCredentials',{profile,credentials:{remember:'session',sudoUsesLogin:false,sudoPassword:'fixture-wrong-secret'}});
    const denied=await finished(await tool('start_task',{sessionId:reused.id,command:'printf MUST_NOT_RUN',sudo:true}));assert.equal(denied.exitCode,1);assert.match(denied.output,/Denied/);assert(!denied.output.includes('MUST_NOT_RUN'));assert(!denied.output.includes('fixture-wrong-secret'));
    await call('saveCredentials',{profile,credentials:{remember:'session',sudoUsesLogin:false,sudoPassword:''}});
    await tool('run_command',{sessionId:reused.id,command:`touch '${linuxRoot}/cached'`});
    const noPassword=await finished(await tool('start_task',{sessionId:reused.id,command:'printf PASSWORDLESS_OK',sudo:true}));assert.equal(noPassword.exitCode,0);assert.match(noPassword.output,/PASSWORDLESS_OK/);
    const longSecret='A'.repeat(16384);await call('saveCredentials',{profile,credentials:{remember:'session',sudoUsesLogin:false,sudoPassword:longSecret}});
    const longCached=await tool('start_task',{sessionId:reused.id,command:'sleep 3; printf LONG_CACHED_OK',sudo:true});assert.equal(longCached.state,'running','unused large password must not block background startup');
    const longResult=await finished(longCached);assert.equal(longResult.exitCode,0);assert.match(longResult.output,/LONG_CACHED_OK/);assert(!longResult.output.includes(longSecret));assert(!commands.join('\n').includes(longSecret));
    await call('saveCredentials',{profile,credentials:{remember:'session',sudoUsesLogin:false,sudoPassword:'fixture-sudo-secret'}});
    for(const task of [zero,nonzero,privileged,unread]){assert(!task.output.includes('fixture-secret'));assert(!task.output.includes('fixture-sudo-secret'));}
    for(const secret of ['fixture-secret','fixture-sudo-secret'])assert(!commands.join('\n').includes(secret));
    const removed=await tool('run_command',{sessionId:reused.id,command:`tmux kill-pane -t '${zero.paneId}'`});assert.equal(removed.exitCode,0);
    const missingTask=await client.callTool({name:'read_task',arguments:{sessionId:reused.id,taskId:zero.taskId}});assert.equal(missingTask.isError,true);assert.match(missingTask.content[0].text,/不存在/);
    report.checks.managedTaskExitStates=true;report.checks.privateTmuxSudo=true;
    survivor=await tool('start_task',{sessionId:reused.id,command:'sleep 3; printf SURVIVES_SSH_DISCONNECT'});
  }
  assert.deepEqual(await evaluate('window.aiPanelEvents'),[],'commands, tasks and logs stay on the MCP channel');
  report.checks.noActivityPanel=true;
  phase='disable keeps foreground connection';
  await call('setMcpEnabled',false);assert.equal((await client.callTool({name:'list_sessions',arguments:{}})).isError,true);
  await evaluate(`window.gooeshell.terminalInput(${JSON.stringify(foregroundSession.id)},'USER_STILL_CONNECTED');true`);await until(()=>foreground.includes('USER_STILL_CONNECTED'),'user terminal');
  report.checks.disableKeepsForeground=true;
  await call('disconnect',foregroundSession.id);await until(()=>peers.size===0,'foreground disconnect');
  await call('setMcpEnabled',true);
  const background=await tool('connect',{connectionId:profile.id});assert.equal(background.reused,false);assert.equal(background.source,'mcp');assert.equal(shells,1);
  await tool('run_command',{sessionId:background.id,command:'printf BACKGROUND_OK'});report.checks.backgroundUsesStoredIdentity=true;
  if(fallbackSurvivor){forceFallback=true;let status;await until(async()=>{status=await tool('read_task',{sessionId:background.id,taskId:fallbackSurvivor.taskId});return status.state==='exited';},'fallback survives reconnect');assert.equal(status.exitCode,0);assert.match(status.output,/FALLBACK_SURVIVED/);forceFallback=false;report.checks.noTmuxSurvivesReconnect=true;}
  if(survivor){let status;await until(async()=>{status=await tool('read_task',{sessionId:background.id,taskId:survivor.taskId});return status.state==='exited';},'background task survives SSH disconnect');assert.equal(status.exitCode,0);assert.match(status.output,/SURVIVES_SSH_DISCONNECT/);report.checks.taskSurvivesReconnect=true;}
  if(fallbackSurvivor){
    phase='a new MCP client discovers tasks after reconnecting';
    await client.close();
    client=new Client({name:'new-chat-task-lookup',version:'1.0'});
    transport=new StdioClientTransport({...config,env:{...config.env},stderr:'pipe'});
    transport.stderr.on('data',bytes=>stderr+=bytes.toString());
    await client.connect(transport);
    const listing=await tool('list_tasks',{sessionId:background.id});
    assert.equal(listing.truncated,false);
    for(const task of [fallbackSurvivor,survivor].filter(Boolean)){
      const entry=listing.tasks.find(item=>item.taskId===task.taskId);
      assert.equal(entry?.state,'exited',task.backend);assert.equal(entry.backend,task.backend);
      assert.equal(entry.exitCode,0);assert.equal('output' in entry,false);
      assert.equal((await tool('read_task',{sessionId:background.id,taskId:entry.taskId})).exitCode,0);
    }
    report.checks.newClientFindsTasks=true;
  }
  const missing={...profile,id:'missing',loginIdentityId:undefined,username:'fixture-user'};await call('saveConnection',{profile:missing,favorite:true});
  const noPassword=await client.callTool({name:'connect',arguments:{connectionId:'missing'}});assert.equal(noPassword.isError,true);assert.match(noPassword.content[0].text,/AUTH_REQUIRED/);report.checks.missingPasswordStaysInApp=true;
  phase='revoking pending connection releases bridge-owned transports';
  const pendingIdentity=await call('saveLoginIdentity',{name:'Pending fixture identity',username:'fixture-user',password:'fixture-secret',remember:'session'});
  const pendingProfile=await call('saveConnection',{profile:{...profile,id:'pending',loginIdentityId:pendingIdentity.id},favorite:true});holdAuth=true;
  const pending=client.callTool({name:'connect',arguments:{connectionId:pendingProfile.id}});await until(()=>heldAuth,'pending authentication');
  await call('setMcpEnabled',false);assert.equal((await pending).isError,true);await until(()=>peers.size===0,'bridge transports released');
  report.checks.revokePendingAndOwnedConnections=true;assert.equal(stderr,'');report.success=true;
}
app.on('browser-window-created',(_event,created)=>{window=created;phase='loading app';window.on('show',()=>window.hide());window.webContents.once('did-finish-load',()=>void run().catch(error=>{report.errors.push(error.stack||String(error));}).finally(async()=>{
  report.phase=phase;
  if(!report.success)try{report.body=await window.webContents.executeJavaScript('document.body.innerText');}catch{}
  if(client)await client.close().catch(()=>{});
  for(const child of children)child.kill();for(const peer of peers)peer.end();server.close();
  if(realShell){
    if(tmux)try{linuxSync('/bin/sh',['-c',`tmux -S '${linuxRoot}/tmux.sock' kill-server 2>/dev/null || true; tmux -S '${linuxRoot}/tasks.sock' kill-server 2>/dev/null || true`]);}catch{}
    try{linuxSync('/usr/bin/env',['python3','-c','import pathlib,shutil,sys; p=pathlib.Path(sys.argv[1]); assert p.parent==pathlib.Path(sys.argv[2]) and p.name.startswith("gooeshell-mcp-") and p.resolve()==p; shutil.rmtree(p)',linuxRoot,temporaryRoot]);}catch(error){report.errors.push('Fixture cleanup: '+error.message);}
  }
  await fs.writeFile(path.join(artifacts,'result.json'),JSON.stringify(report,null,2));app.exit(report.success&&!report.errors.length?0:1);
}));});
server.listen(0,'127.0.0.1',()=>require('../../dist-main/main/main.js'));
