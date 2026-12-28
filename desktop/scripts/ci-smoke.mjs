import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [target, arch] = process.argv.slice(2);
const platform = { win: 'win32', mac: 'darwin', linux: 'linux' }[target];
assert.equal(process.platform, platform, 'Smoke tests must use a native runner');
assert.equal(process.arch, arch, 'Smoke tests must use the native architecture');
const release = path.resolve(process.env.GOOESHELL_SMOKE_RELEASE || 'release');
const defaultExecutable = target === 'win' ? path.join(release, 'win-unpacked/GooeShell.exe')
  : target === 'mac' ? path.join(release, arch === 'arm64' ? 'mac-arm64' : 'mac', 'GooeShell.app/Contents/MacOS/GooeShell')
  : path.join(release, 'linux-unpacked/gooeshell');
const executable = process.env.GOOESHELL_SMOKE_EXECUTABLE ? path.resolve(process.env.GOOESHELL_SMOKE_EXECUTABLE) : defaultExecutable;
const nodeExecutable = process.env.GOOESHELL_SMOKE_NODE_EXECUTABLE ? path.resolve(process.env.GOOESHELL_SMOKE_NODE_EXECUTABLE) : executable;
const packageLabel = process.env.GOOESHELL_SMOKE_PACKAGE || '';
assert.match(packageLabel, /^[a-zA-Z0-9-]*$/, 'Invalid package smoke label');
await fs.access(executable);
await fs.access(nodeExecutable);
const output = path.resolve('test-output');
await fs.mkdir(output, { recursive: true });
const data = await fs.mkdtemp(path.join(output, 'smoke-data-'));
const reportFile = path.join(output, `smoke-${target}-${arch}${packageLabel ? '-' + packageLabel : ''}.json`);
const reservation = createServer();
await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
const port = reservation.address().port;
await new Promise(resolve => reservation.close(resolve));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.GOOESHELL_DEV_URL;
const started = Date.now();
const diagnostics = { phase: 'launch', phases: [], commands: [], events: [] };
function phase(name) { diagnostics.phase = name; diagnostics.phases.push({ name, elapsedMs: Date.now() - started }); }
const child = spawn(executable, [
  `--user-data-dir=${data}`, `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
  // A covered Windows test window still needs animation frames for CodeMirror's input flush on close.
  ...(target === 'win' ? ['--disable-features=CalculateNativeWinOcclusion'] : []),
  // Ubuntu hosted runners restrict user namespaces; this is limited to the disposable CI launch.
  ...(target === 'linux' ? ['--no-sandbox'] : []),
], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = '';
let launchError;
child.stdout.on('data', bytes => { logs = (logs + bytes.toString()).slice(-12_000); });
child.stderr.on('data', bytes => { logs = (logs + bytes.toString()).slice(-12_000); });
child.once('error', error => { launchError = error; });
const stopped = new Promise(resolve => child.once('close', resolve));
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const deadline = started + 45_000;
let socket;
let mcpClient;
let nextId = 0;
const pending = new Map();
async function call(method, params = {}, timeoutMs = Math.max(1, deadline - Date.now())) {
  const id = ++nextId;
  const command = { id, method, phase: diagnostics.phase, startedMs: Date.now() - started };
  diagnostics.commands.push(command);
  const result = new Promise((resolve, reject) => {
    const finish = (error, value) => {
      clearTimeout(timer); pending.delete(id); command.elapsedMs = Date.now() - started - command.startedMs;
      if (error) { command.error = String(error); reject(error); } else { command.completed = true; resolve(value); }
    };
    const timer = setTimeout(() => finish(new Error(`Packaged application inspection timed out in ${command.phase} (${method})`)), timeoutMs);
    pending.set(id, { resolve: value => finish(undefined, value), reject: error => finish(error) });
    try { socket.send(JSON.stringify({ id, method, params })); } catch (error) { finish(error); }
  });
  return result;
}
async function until(check) {
  while (Date.now() < deadline) {
    if (launchError) throw launchError;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Packaged application exited before its home screen became ready');
    const value = await check();
    if (value) return value;
    await pause(150);
  }
  throw new Error(`Packaged application did not become ready within 45 seconds (${diagnostics.phase})`);
}
const watchdog = setTimeout(() => {
  for (const item of [...pending.values()]) item.reject(new Error(`Packaged application inspection timed out in ${diagnostics.phase}`));
  socket?.close();
  child.kill();
}, 50_000);
try {
  phase('discover packaged page');
  const page = await until(async () => {
    try {
      const targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) }).then(response => response.json());
      return targets.find(item => item.type === 'page' && item.url.startsWith('file:') && item.webSocketDebuggerUrl);
    } catch { return undefined; }
  });
  diagnostics.page = { id: page.id, url: page.url, title: page.title };
  phase('connect page inspector');
  socket = new WebSocket(page.webSocketDebuggerUrl);
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method && ['Runtime.exceptionThrown', 'Inspector.targetCrashed', 'Page.javascriptDialogOpening'].includes(message.method)) {
      diagnostics.events.push({ method: message.method, params: message.params, elapsedMs: Date.now() - started });
    }
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    message.error ? item.reject(new Error(JSON.stringify(message.error))) : item.resolve(message.result);
  });
  socket.addEventListener('close', () => {
    for (const item of [...pending.values()]) item.reject(new Error('Application inspection connection closed'));
    pending.clear();
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Packaged page inspector did not open before the startup deadline')), Math.max(1, deadline - Date.now()));
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', error => { clearTimeout(timer); reject(error); }, { once: true });
  });
  await call('Runtime.enable'); await call('Page.enable');
  phase('wait for rendered home');
  await until(async () => {
    const result = await call('Runtime.evaluate', {
      expression: 'Boolean(window.gooeshell && document.querySelector("#server-sidebar") && document.body.innerText.includes("快速连接"))', returnByValue: true,
    });
    return result.result?.value;
  });
  // windowsHide can override the app's first show(). CodeMirror's public
  // measure/IME flush requires a visible page, just as user editing does.
  phase('show packaged workspace before interactive checks');
  const visibility = await call('Runtime.evaluate', { expression: 'window.gooeshell.maximize(); true', returnByValue: true });
  assert.equal(visibility.exceptionDetails, undefined, 'Packaged window could not be shown');
  await until(async () => (await call('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true })).result?.value === 'visible');
  phase('read initial settings through packaged IPC');
  const result = await call('Runtime.evaluate', {
    expression: '(async () => { const state = await window.gooeshell.initial(); return { version: state.version, profiles: state.profiles.length, theme: state.settings.theme, title: document.title, paste: { keyboard: state.settings.shortcuts.paste, mouse: state.settings.shortcuts.pasteMouse, legacySwitch: Object.hasOwn(state.settings, "rightClickPaste") } }; })()',
    returnByValue: true, awaitPromise: true,
  });
  assert.equal(result.exceptionDetails, undefined, 'Packaged preload or main IPC failed');
  const state = result.result.value;
  diagnostics.initial = state;
  phase('read system font catalog through packaged IPC');
  const fontResult = await call('Runtime.evaluate', { expression: '(async () => (await window.gooeshell.fontCatalog()).length)()', returnByValue: true, awaitPromise: true });
  assert.equal(fontResult.exceptionDetails, undefined, 'Packaged font catalog IPC failed');
  state.fonts = fontResult.result.value;
  const { version } = JSON.parse(await fs.readFile('package.json', 'utf8'));
  assert.equal(state.version, version);
  assert.equal(state.title, 'GooeShell', 'The packaged home window must use the product display name');
  assert.equal(state.profiles, 0, 'Smoke launch must use its isolated settings directory');
  assert.equal(state.theme, 'dark');
  assert.deepEqual(state.paste, { keyboard: 'Ctrl+Shift+V', mouse: '', legacySwitch: false }, 'Keyboard and mouse paste settings must be independent');
  assert.ok(state.fonts > 0, 'Font catalog must provide usable font choices');
  phase('inspect packaged quick connection choices');
  const quickConnection = await call('Runtime.evaluate', {
    expression: `(async()=>{
      const visible=node=>!!node && node.getClientRects().length>0;
      const home=document.querySelector('.connection-home');
      if(!home || home.querySelector('.local-terminal-launcher') || document.querySelector('[aria-label="新建本地终端"]'))throw new Error('Unexpected standalone local launcher');
      if(home.querySelectorAll('.empty-actions button').length!==1)throw new Error('Home settings entry must not duplicate the toolbar');
      const quick=[...document.querySelectorAll('button')].find(button=>visible(button) && button.textContent.trim()==='快速连接');
      if(!quick)throw new Error('Missing quick connection entry');quick.click();
      await new Promise(resolve=>setTimeout(resolve,100));
      const dialog=document.querySelector('[role="dialog"][aria-label="快速连接"]');
      const local=[...dialog.querySelectorAll('.quick-connect-type button')].find(button=>button.textContent==='本地终端');
      if(!local || !visible(dialog.querySelector('#host-address')))throw new Error('SSH default type unavailable');local.click();
      await new Promise(resolve=>setTimeout(resolve,100));
      if(!visible(dialog.querySelector('.local-terminal-launcher')) || visible(dialog.querySelector('#host-address')))throw new Error('Local type did not replace SSH fields');
      if(!dialog.querySelector('[aria-label="本地终端 Shell"] option:not(:disabled)'))throw new Error('Local Shell catalog missing');
      dialog.querySelector('[aria-label="关闭连接设置"]').click();
      await new Promise(resolve=>setTimeout(resolve,50));
      if(document.querySelector('[role="dialog"]'))throw new Error('Quick connection did not close');
      return {cleanHome:true,sshDefault:true,localChoice:true,cancel:true};
    })()`, returnByValue:true,awaitPromise:true,
  });
  assert.equal(quickConnection.exceptionDetails,undefined,'Packaged quick connection interface failed');
  phase('open and close the floating transfer list');
  const transfers = await call('Runtime.evaluate', {
    expression: `(async()=>{
      const button = document.querySelector('.titlebar [aria-label="传输管理"]');
      if (!button || document.querySelector('.titlebar [aria-label*="AI"], .titlebar [aria-label*="主题"], #file-manager .transfer-area')) return false;
      const home = document.querySelector('.connection-home');
      button.click();
      await new Promise(resolve=>setTimeout(resolve,100));
      const panel = document.querySelector('.transfer-popover[role="dialog"] #transfer-workspace');
      if (!panel?.getClientRects().length || button.getAttribute('aria-expanded') !== 'true') return false;
      if (!home?.getClientRects().length || document.querySelector('[data-tab-kind="transfers"]')) return false;
      panel.querySelector('[aria-label="关闭传输管理"]').click();
      await new Promise(resolve=>setTimeout(resolve,100));
      return !panel.isConnected && button.getAttribute('aria-expanded') === 'false' && !!home.getClientRects().length;
    })()`, returnByValue:true, awaitPromise:true,
  });
  assert.equal(transfers.result.value,true,'Packaged transfer list must float over the current workspace without creating a tab');
  phase('exercise packaged MCP adapter');
  const mcpInitial=await call('Runtime.evaluate',{expression:'window.gooeshell.mcpStatus()',returnByValue:true,awaitPromise:true});
  assert.equal(mcpInitial.result.value.enabled,false);
  const mcpEnabled=await call('Runtime.evaluate',{expression:'window.gooeshell.setMcpEnabled(true)',returnByValue:true,awaitPromise:true});
  assert.equal(mcpEnabled.exceptionDetails,undefined,'Packaged MCP bridge could not start');
  const mcpTransport=new StdioClientTransport({...mcpEnabled.result.value.config,stderr:'pipe'});let mcpErrors='';
  mcpTransport.stderr.on('data',bytes=>mcpErrors+=bytes.toString());
  mcpClient=new McpClient({name:'gooeshell-package-check',version:'1.0.0'});await mcpClient.connect(mcpTransport);
  assert.equal(mcpClient.getServerVersion()?.version,version);
  const instructions=mcpClient.getInstructions()||'';
  assert.match(instructions,/start_task[\s\S]*read_task[\s\S]*read_log[\s\S]*show_in_app（kind=transfer/,'Packaged MCP must explain task, log and transfer tools');
  assert.doesNotMatch(instructions,/kind=(activity|task|log)/,'Packaged MCP must not direct clients to the removed activity panel');
  const toolNames=(await mcpClient.listTools()).tools.map(tool=>tool.name);
  assert.deepEqual(toolNames,['list_connections','list_sessions','list_connection_options','create_connection','connect','run_command','run_commands','start_task','list_tasks','read_task','wait_task','stop_task','read_log','read_remote_text','write_remote_text','edit_remote_text','transfer_file','transfer_between_servers','list_transfers','read_transfer','wait_transfer','pause_transfer','stop_transfer','stop_transfers','show_in_app','bridge_status']);
  const offlineBatch=await mcpClient.callTool({name:'run_commands',arguments:{sessionIds:['isolated-missing'],command:'true'}});
  assert.equal(offlineBatch.isError,undefined);
  const [offline]=JSON.parse(offlineBatch.content[0].text).results;
  assert.equal(offline.sessionId,'isolated-missing');assert.match(offline.error,/会话已断开/);
  const bridgeStatus=await mcpClient.callTool({name:'bridge_status',arguments:{}});
  assert.equal(bridgeStatus.isError,undefined);
  assert.deepEqual(JSON.parse(bridgeStatus.content[0].text),{connected:true,appVersion:version,adapterVersion:version,versionMatch:true});
  const mcpConnections=await mcpClient.callTool({name:'list_connections',arguments:{}});
  assert.equal(mcpConnections.isError,undefined);assert.deepEqual(JSON.parse(mcpConnections.content[0].text),[]);
  const sessions=await mcpClient.callTool({name:'list_sessions',arguments:{}});
  assert.equal(sessions.isError,undefined);assert.deepEqual(JSON.parse(sessions.content[0].text),[]);
  const transfersList=await mcpClient.callTool({name:'list_transfers',arguments:{}});
  assert.equal(transfersList.isError,undefined);assert.deepEqual(JSON.parse(transfersList.content[0].text),[]);
  const descriptorFile=mcpEnabled.result.value.config.args[1];
  phase('exercise packaged CLI and remote helper');
  const cliScript=mcpEnabled.result.value.config.args[0].replace(/mcp-stdio\.js$/,'cli.js');
  const cliResult=await new Promise((resolve,reject)=>execFile(nodeExecutable,[cliScript,'--bridge',descriptorFile,'bridge-status'],{env:{...env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,timeout:15000,maxBuffer:65536},(error,stdout,stderr)=>error?reject(new Error(stderr||error.message)):resolve(JSON.parse(stdout))));
  assert.deepEqual(cliResult,{connected:true,appVersion:version,adapterVersion:version,versionMatch:true});
  await fs.access(mcpEnabled.result.value.cliPath);
  if(target!=='win')await fs.access(mcpEnabled.result.value.cliPath,1);
  const launcher=mcpEnabled.result.value.cliPath;
  const launcherExecutable=target==='win'?'powershell.exe':launcher;
  const launcherArgs=target==='win'?['-NoProfile','-NonInteractive','-Command','& $env:GOOESHELL_TEST_LAUNCHER --bridge $env:GOOESHELL_TEST_DESCRIPTOR list-sessions; exit $LASTEXITCODE']:['--bridge',descriptorFile,'list-sessions'];
  const launched=await new Promise((resolve,reject)=>execFile(launcherExecutable,launcherArgs,{env:{...env,GOOESHELL_TEST_LAUNCHER:launcher,GOOESHELL_TEST_DESCRIPTOR:descriptorFile},windowsHide:true,timeout:15000,maxBuffer:65536},(error,stdout,stderr)=>error?reject(new Error(stderr||error.message)):resolve(JSON.parse(stdout))));
  assert.deepEqual(launched,[],'The distributed CLI launcher must reach the isolated bridge');
  const helperCheck=await new Promise((resolve,reject)=>execFile(nodeExecutable,['-e','const fs=require("fs"),path=require("path");const data=fs.readFileSync(path.join(path.dirname(process.argv[1]),"server-transfer-agent.py"),"utf8");if(!data.includes("class Agent:"))process.exit(1);',cliScript],{env:{...env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,timeout:15000},error=>error?reject(error):resolve(true)));
  const descriptor=JSON.parse(await fs.readFile(descriptorFile,'utf8'));
  await fs.writeFile(descriptorFile,JSON.stringify({...descriptor,port:1,token:'0'.repeat(64)}));
  await call('Runtime.evaluate',{expression:'window.gooeshell.mcpStatus()',returnByValue:true,awaitPromise:true});
  assert.deepEqual(JSON.parse(await fs.readFile(descriptorFile,'utf8')),descriptor,'Packaged settings must repair stale bridge metadata');
  await fs.unlink(descriptorFile);
  await until(async()=>{try{return JSON.parse(await fs.readFile(descriptorFile,'utf8')).token===descriptor.token;}catch{return false;}});
  const recoveredSessions=await mcpClient.callTool({name:'list_sessions',arguments:{}});
  assert.equal(recoveredSessions.isError,undefined,'Packaged adapter must recover after descriptor deletion');
  const mcpUi=await call('Runtime.evaluate',{expression:`(async()=>{
    document.querySelector('.titlebar [aria-label="设置"]').click();await new Promise(resolve=>setTimeout(resolve,50));
    [...document.querySelectorAll('.settings-tabs button')].find(button=>button.textContent==='AI 与 MCP').click();
    const limit=Date.now()+3000;while(!document.querySelector('#mcp-config')){if(Date.now()>limit)throw new Error('MCP settings did not load');await new Promise(resolve=>setTimeout(resolve,20));}
    return {enabled:document.querySelector('[aria-label="启用本机 MCP 桥接"]').getAttribute('aria-checked'),config:JSON.parse(document.querySelector('#mcp-config').value)};
  })()`,returnByValue:true,awaitPromise:true});
  assert.equal(mcpUi.exceptionDetails,undefined,'Packaged MCP settings page failed');assert.equal(mcpUi.result.value.enabled,'true');
  assert.deepEqual(mcpUi.result.value.config.mcpServers.gooeshell,mcpEnabled.result.value.config);
  try{const screenshot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false},2500);await fs.writeFile(path.join(output,`mcp-settings-${target}-${arch}${packageLabel?'-'+packageLabel:''}.png`),Buffer.from(screenshot.data,'base64'));}catch(error){diagnostics.mcpScreenshot=String(error);}
  await call('Runtime.evaluate',{expression:`[...document.querySelectorAll('.settings-dialog .modal-footer button')].find(button=>button.textContent==='关闭').click()`});
  await call('Runtime.evaluate',{expression:'window.gooeshell.setMcpEnabled(false)',returnByValue:true,awaitPromise:true});
  assert.equal((await mcpClient.callTool({name:'list_sessions',arguments:{}})).isError,true);
  await mcpClient.close();mcpClient=undefined;assert.equal(mcpErrors,'');
  state.mcp={stdio:true,tools:toolNames.length,bridgeStatus:true,revoked:true,descriptorRecovery:true,cli:true,remoteHelper:helperCheck};
  const fileRoot = await fs.mkdtemp(path.join(output, 'smoke-files-'));
  const selected = path.join(fileRoot, 'selected'), leaf = path.join(selected, 'new.txt');
  const keep = path.join(fileRoot, 'keep.txt'); await fs.writeFile(keep, 'outside selected tree');
  phase('exercise packaged file operations');
  const files = await call('Runtime.evaluate', {
    expression: `(async()=>{
      const api=window.gooeshell, request={side:'local',sessionId:''};
      await api.mkdir({...request,path:${JSON.stringify(selected)}});
      await api.createFile({...request,path:${JSON.stringify(leaf)}});
      await api.writeFile({...request,path:${JSON.stringify(leaf)},text:'preserve original'});
      let rejected=false;try{await api.createFile({...request,path:${JSON.stringify(leaf)}});}catch{rejected=true;}
      const text=await api.readFile({...request,path:${JSON.stringify(leaf)}});
      await api.removeFile({...request,path:${JSON.stringify(selected)},recursive:true});
      document.querySelector('[aria-label="展开文件管理"]')?.click();
      await new Promise(resolve=>setTimeout(resolve,50));
      document.querySelector('[aria-label="展开本地文件栏"]')?.click();
      return {rejected,text:text.text,toolbar:!!document.querySelector('.file-actions-toolbar, .file-selection-bar'),followInPathBar:!!document.querySelector('[data-side="remote"] .file-pane-toolbar [aria-label="跟随终端目录"]'),remoteDisabled:document.querySelector('[aria-label="跟随终端目录"]').disabled};
    })()`, returnByValue: true, awaitPromise: true,
  });
  assert.equal(files.exceptionDetails, undefined, 'Packaged file mutation IPC failed');
  assert.deepEqual(files.result.value, {rejected:true,text:'preserve original',toolbar:false,followInPathBar:true,remoteDisabled:true});
  assert.equal(await fs.readFile(keep, 'utf8'), 'outside selected tree');
  assert.equal(await fs.stat(selected).then(()=>true,()=>false), false);
  phase('exercise packaged external editor launch');
  // A disposable Node script stands in for a configured editor. Never open the
  // user's default app or read a real document during package verification.
  const externalFile = path.join(fileRoot, 'external editor & literal.cjs'), externalMarker = path.join(fileRoot, 'external-opened.json');
  await fs.writeFile(externalFile, `require('node:fs').writeFileSync(${JSON.stringify(externalMarker)},JSON.stringify({file:process.argv[1]}));`);
  const externalEditor = await call('Runtime.evaluate', {
    expression: `(async()=>{const api=window.gooeshell,settings=(await api.initial()).settings;
      let scriptBlocked=false;try{await api.openExternalEditor({side:'local',sessionId:'',path:${JSON.stringify(externalFile)}});}catch(error){scriptBlocked=String(error).includes('指定文本编辑器');}
      try{await api.saveSettings({...settings,externalEditorPath:${JSON.stringify(path.join(fileRoot, 'must-not-launch.exe'))},externalEditorByExtension:{'.cjs':${JSON.stringify(process.execPath)}}});
        const saved=(await api.initial()).settings;
        const result=await api.openExternalEditor({side:'local',sessionId:'',path:${JSON.stringify(externalFile)}});
        await api.saveSettings({...settings,externalEditorPath:${JSON.stringify(process.execPath)},externalEditorByExtension:{'.cjs':''}});
        let explicitSystemBlocked=false;try{await api.openExternalEditor({side:'local',sessionId:'',path:${JSON.stringify(externalFile)}});}catch(error){explicitSystemBlocked=String(error).includes('指定文本编辑器');}
        return{scriptBlocked,explicitSystemBlocked,typeRuleSaved:saved.externalEditorByExtension['.cjs']===${JSON.stringify(process.execPath)},localResult:result,jobs:(await api.externalEdits()).length};
      }finally{await api.saveSettings(settings);}
    })()`, returnByValue: true, awaitPromise: true,
  });
  assert.equal(externalEditor.exceptionDetails, undefined, 'Packaged external editor IPC failed');
  assert.deepEqual(externalEditor.result.value, { scriptBlocked: true, explicitSystemBlocked: true, typeRuleSaved: true, localResult: null, jobs: 0 });
  await until(() => fs.stat(externalMarker).then(() => true, () => false));
  assert.equal(JSON.parse(await fs.readFile(externalMarker, 'utf8')).file, externalFile, 'Editor received the exact literal path');
  state.externalEditor = { ...externalEditor.result.value, configuredProgramLaunched: true };
  phase('exercise packaged editor palette through local file list');
  const editorFile = path.join(fileRoot, 'palette-smoke.yml');
  const editorText = 'services:\n  smoke:\n    image: "gooeshell:test"\n    replicas: 2\n';
  await fs.writeFile(editorFile, editorText);
  const editorPalette = await call('Runtime.evaluate', {
    expression: `(async()=>{
      const wait=async(check,label)=>{const limit=Date.now()+6000;while(!check()){if(Date.now()>limit)throw new Error('Editor palette timeout: '+label);await new Promise(resolve=>setTimeout(resolve,30));}};
      const input=document.querySelector('[data-side="local"] [aria-label="本地目录路径"]');
      if(!input || !input.getClientRects().length)throw new Error('Local file list unavailable');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(fileRoot)});input.dispatchEvent(new Event('input',{bubbles:true}));
      await new Promise(resolve=>setTimeout(resolve,0));input.form.requestSubmit();
      const row=()=>[...document.querySelectorAll('[data-side="local"] [data-file-path]')].find(item=>item.dataset.filePath===${JSON.stringify(editorFile)});
      await wait(row,'local YAML entry');
      const open=async()=>{row().dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));await wait(()=>document.querySelector('.text-editor-dialog .cm-editor')?.textContent.includes('services:'),'lazy editor load');};
      const select=()=>document.querySelector('.text-editor-dialog [aria-label="编辑器配色"]');
      const background=()=>getComputedStyle(document.querySelector('.text-editor-dialog .cm-editor')).backgroundColor;
      const light=color=>color.match(/[0-9.]+/g)?.slice(0,3).every(value=>Number(value)>200);
      const choose=async(value)=>{select().value=value;select().dispatchEvent(new Event('change',{bubbles:true}));await wait(()=>select()?.value===value&&!select().disabled,'save '+value);};
      await open();
      if(select().value!=='auto')throw new Error('Unexpected initial editor palette');
      const darkBackground=background();await choose('paper');await wait(()=>light(background()),'paper colors');
      const paperBackground=background();
      if((await window.gooeshell.initial()).settings.editorPalette!=='paper')throw new Error('Editor palette was not persisted');
      document.querySelector('[aria-label="关闭编辑器"]').click();await wait(()=>!document.querySelector('.text-editor-dialog'),'close editor');
      await open();if(select().value!=='paper'||!light(background()))throw new Error('Reopened editor lost paper palette');
      await choose('auto');await wait(()=>background()===darkBackground,'restore automatic colors');
      if((await window.gooeshell.initial()).settings.editorPalette!=='auto')throw new Error('Automatic editor palette was not restored');
      document.querySelector('[aria-label="关闭编辑器"]').click();await wait(()=>!document.querySelector('.text-editor-dialog'),'final close');
      return {openedFromFileList:true,darkBackground,paperBackground,persisted:true,reopened:true,restored:'auto'};
    })()`, returnByValue:true,awaitPromise:true,
  });
  assert.equal(editorPalette.exceptionDetails,undefined,'Packaged editor palette interface failed');
  state.editorPalette=editorPalette.result.value;
  assert.notEqual(state.editorPalette.darkBackground,state.editorPalette.paperBackground);
  assert.equal(await fs.readFile(editorFile,'utf8'),editorText,'Palette selection must not modify the file');
  phase('exercise packaged local terminal through IPC');
  const localTerminal = await call('Runtime.evaluate', {
    expression: `(async()=>{
      const api=window.gooeshell, shells=await api.listLocalShells();
      const selected=shells.find(item=>item.available && ${JSON.stringify(target)}==='win' && item.id==='cmd') || shells.find(item=>item.available && item.isDefault);
      if(!selected)throw new Error('No installed local shell');
      const decoder=new TextDecoder(), events=[], sessions=[];let text='',bytes=0;
      const unsubscribe=api.onEvent(event=>{
        events.push(event);
        if(event.type==='terminal'){
          const raw=Uint8Array.from(atob(event.data),char=>char.charCodeAt(0));
          text+=decoder.decode(raw,{stream:true});bytes+=event.bytes;api.terminalAck(event.sessionId,event.bytes);
        }
      });
      const until=async(check,label)=>{const limit=Date.now()+10000;while(!check()){if(Date.now()>limit)throw new Error('Local terminal timeout: '+label);await new Promise(resolve=>setTimeout(resolve,30));}};
      try{
        const session=await api.createLocalSession({shell:selected.id,cwd:${JSON.stringify(fileRoot)},cols:80,rows:24});sessions.push(session.id);
        if(session.kind!=='local'||session.cwd!==${JSON.stringify(fileRoot)})throw new Error('Incorrect local session');
        let remoteRejected=false;try{await api.remoteList({sessionId:session.id,path:'/'});}catch{remoteRejected=true;}
        if(!remoteRejected)throw new Error('Local terminal exposed remote directory operations');
        api.terminalResize(session.id,120,40);
        const cmd=selected.id==='cmd';
        api.terminalInput(session.id,cmd?'echo GOOPKG_中文\\r':"printf 'GOOPKG_%s\\\\n' '中文'\\r");
        await until(()=>cmd?(text.match(/GOOPKG_中文/g)||[]).length>=2:text.includes('GOOPKG_中文'),'Chinese output');
        api.terminalInput(session.id,cmd?'ping -t 127.0.0.1\\r':'sleep 30\\r');
        await new Promise(resolve=>setTimeout(resolve,200));api.terminalInput(session.id,'\\x03');
        await new Promise(resolve=>setTimeout(resolve,200));
        api.terminalInput(session.id,cmd?'echo GOOPKG_CANCEL_OK\\r':"printf 'GOOPKG_CANCEL_%s\\\\n' OK\\r");
        await until(()=>cmd?(text.match(/GOOPKG_CANCEL_OK/g)||[]).length>=2:text.includes('GOOPKG_CANCEL_OK'),'Ctrl+C');
        api.terminalResize(session.id,97,31);api.terminalInput(session.id,'exit\\r');
        await until(()=>events.some(event=>event.type==='sessionClosed'&&event.sessionId===session.id),'exit');
        const early=await api.createLocalSession({shell:selected.id,cwd:${JSON.stringify(fileRoot)}});sessions.push(early.id);
        if(early.id===session.id)throw new Error('Local process reused a stale session id');
        await api.disconnect(early.id);
        await until(()=>events.some(event=>event.type==='sessionClosed'&&event.sessionId===early.id),'early close');
        return {shell:selected.id,chinese:true,ctrlC:true,resize:true,exit:true,earlyClose:true,remoteRejected,bytes};
      }finally{for(const id of sessions)await api.disconnect(id).catch(()=>{});unsubscribe();}
    })()`, returnByValue:true,awaitPromise:true,
  });
  assert.equal(localTerminal.exceptionDetails,undefined,'Packaged native local terminal IPC failed');
  assert.ok(localTerminal.result.value.bytes>0,'Packaged local terminal returned no output');
  const resources = target === 'mac' ? path.resolve(path.dirname(nodeExecutable), '../Resources') : path.join(path.dirname(nodeExecutable), 'resources');
  // Load the library from the packaged ASAR with the packaged Node runtime.
  // This catches production dependencies accidentally left in devDependencies.
  const archiveSmoke = String.raw`
    const fs=require('node:fs/promises'),path=require('node:path');
    const {packLocalArchive,extractLocalArchive}=require(process.argv[2]);
    (async()=>{
      const root=process.argv[1],source=path.join(root,'archive-source'),target=path.join(root,'archive-target');
      await fs.mkdir(path.join(source,'空目录'),{recursive:true});await fs.mkdir(target);
      const text='gooeshell 压缩传输';await fs.writeFile(path.join(source,'中文.txt'),text);
      const archive=path.join(root,'smoke.tar.gz'),signal=new AbortController().signal;
      const packed=await packLocalArchive(source,archive,signal);
      const extracted=await extractLocalArchive(archive,target,'archive-source',signal,()=>{},packed.originalBytes);
      if(await fs.readFile(path.join(target,'archive-source','中文.txt'),'utf8')!==text)throw new Error('Archive contents changed');
      if(!(await fs.stat(path.join(target,'archive-source','空目录'))).isDirectory())throw new Error('Missing empty directory');
      if(extracted.entries!==3)throw new Error('Unexpected archive entries');
      console.log(JSON.stringify({entries:extracted.entries,bytes:extracted.originalBytes}));
    })().catch(error=>{console.error(error);process.exitCode=1;});
  `;
  phase('exercise packaged archive dependency');
  const archiveResult = await new Promise((resolve, reject) => execFile(nodeExecutable,
    ['-e', archiveSmoke, fileRoot, path.join(resources, 'app.asar/dist-main/main/local-archive.js')],
    { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024 },
    (error, stdout, stderr) => error ? reject(new Error(`Packaged archive smoke failed: ${stderr || error.message}`)) : resolve(JSON.parse(stdout.trim()))));
  phase('complete');
  await fs.writeFile(reportFile, JSON.stringify({ success: true, target, arch, ...state, quickConnection:quickConnection.result.value, files:files.result.value, localTerminal:localTerminal.result.value, archive:archiveResult, elapsedMs: Date.now() - started, diagnostics }, null, 2) + '\n');
  console.log(`Packaged application smoke passed: ${target}-${arch} ${version}`);
} catch (error) {
  clearTimeout(watchdog);
  // An unresolved async IPC promise does not necessarily stop the renderer.
  // Capture its state without calling that IPC again; bound diagnostics rather
  // than hiding the original failure behind another unbounded inspector call.
  if (socket?.readyState === WebSocket.OPEN) {
    const checks = await Promise.allSettled([
      call('Runtime.evaluate', { expression: '({readyState:document.readyState,title:document.title,visibility:document.visibilityState,focused:document.hasFocus(),preload:!!window.gooeshell,sidebar:!!document.querySelector("#server-sidebar"),text:document.body?.innerText.slice(0,12000),dialogs:document.querySelectorAll("[role=dialog]").length})', returnByValue: true }, 2500),
      call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, 2500),
    ]);
    diagnostics.failureSnapshot = checks[0].status === 'fulfilled' ? checks[0].value.result?.value : { error: String(checks[0].reason) };
    // Keep the image with the JSON artifact already collected on every CI host.
    diagnostics.failureScreenshot = checks[1].status === 'fulfilled' ? { format: 'png', base64: checks[1].value.data } : { error: String(checks[1].reason) };
  }
  await fs.writeFile(reportFile, JSON.stringify({ success: false, target, arch, error: String(error), elapsedMs: Date.now() - started, diagnostics, logs }, null, 2) + '\n');
  throw error;
} finally {
  clearTimeout(watchdog);
  await mcpClient?.close().catch(()=>{});
  socket?.close();
  if (child.exitCode === null && child.signalCode === null) child.kill();
  await Promise.race([stopped, pause(3000)]);
}
