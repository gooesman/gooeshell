import {createServer,type Server,type IncomingMessage,type ServerResponse} from 'node:http';
import {randomBytes,randomUUID} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import type {BridgeCommandResult,BridgeTaskRead,BridgeTaskResult,McpStatus} from '../shared/mcp';
import type {TransferInfo} from '../shared/types';
import {adapterPaths} from './bridge-client';
import {packageVersion,parseMcpCall,type McpToolName} from './mcp-tools';

const waitLimit=8,operationLimit=8,controlReserve=2;
const taskKey=({sessionId,taskId}:Pick<BridgeTaskRead,'sessionId'|'taskId'>)=>JSON.stringify([sessionId,taskId]);
const errorMessage=(error:unknown)=>error instanceof Error?error.message:String(error);

export class McpBridge {
  private server?:Server;
  lastCodex?:{version:string;pathMatch:boolean;observedAt:number};
  private token='';
  private port=0;
  private active=new Map<AbortController,'pending'|'wait'|'operation'>();
  private taskEvents=new EventEmitter();
  private changes:Promise<unknown>=Promise.resolve();
  private maintenance?:ReturnType<typeof setInterval>;
  readonly file:string;
  constructor(directory:string,private readonly config:McpStatus['config'],private readonly call:(name:McpToolName,args:any,signal:AbortSignal)=>Promise<unknown>,private readonly disconnected:()=>Promise<void>){this.file=path.join(directory,'mcp-bridge.json');}
  status():McpStatus{return{available:true,enabled:!!this.server,config:this.config};}
  refreshStatus():Promise<McpStatus>{
    const change=this.changes.catch(()=>{}).then(async()=>{await this.ensureDescriptor();return this.status();});
    this.changes=change;return change;
  }
  private async ensureDescriptor(){
    if(!this.server)return;
    let saved;
    try{saved=JSON.parse(await fs.readFile(this.file,'utf8'));}
    catch(error){if(!(error instanceof SyntaxError)&&(error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    if(saved?.enabled!==true||saved.port!==this.port||saved.token!==this.token)await this.persist(true);
  }
  async load():Promise<void>{
    let enabled=false;
    try{const saved=JSON.parse(await fs.readFile(this.file,'utf8'));if(typeof saved.enabled!=='boolean')throw new Error('MCP 设置无效');enabled=saved.enabled;}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    if(enabled)await this.setEnabled(true);
  }
  setEnabled(enabled:boolean):Promise<McpStatus>{
    const change=this.changes.catch(()=>{}).then(async()=>{
      if(typeof enabled!=='boolean')throw new Error('MCP 开关无效');
      if(enabled&&!this.server){
        const server=createServer((request,response)=>{void this.handle(request,response);});
        this.token=randomBytes(32).toString('hex');
        await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
        this.port=(server.address() as {port:number}).port;this.server=server;
        try{await this.persist(true);}catch(error){await this.close();throw error;}
        this.maintenance=setInterval(()=>{void this.refreshStatus().catch(error=>console.warn('MCP 桥接状态文件检查失败：'+(error instanceof Error?error.message:String(error))));},5000);
        this.maintenance.unref();
      }else if(!enabled){await this.close();await this.persist(false);}
      else await this.ensureDescriptor();
      return this.status();
    });
    this.changes=change;return change;
  }
  private async persist(enabled:boolean){
    await fs.mkdir(path.dirname(this.file),{recursive:true});const temporary=this.file+'.'+randomUUID()+'.tmp';
    try{await fs.writeFile(temporary,JSON.stringify({enabled,...(enabled?{port:this.port,token:this.token}:{})}),{mode:0o600});await fs.rename(temporary,this.file);}
    finally{await fs.unlink(temporary).catch(()=>{});}
  }
  private async waitTask({timeoutMs,...query}:BridgeTaskRead&{timeoutMs:number},signal:AbortSignal){
    const timeout=AbortSignal.timeout(timeoutMs),until=AbortSignal.any([signal,timeout]);
    let task:BridgeTaskResult|undefined;
    try{
      for(let interval=1000;;interval=Math.min(interval*2,4000)){
        until.throwIfAborted();
        task=await this.invoke('read_task',query,until) as BridgeTaskResult;
        if(task.state==='exited'||task.state==='unknown')return {...task,timedOut:false};
        // Other clients can observe or stop this task. Detached jobs have no
        // persistent SSH channel, so also reconcile at a bounded rate.
        const tick=AbortSignal.timeout(interval);
        try{await once(this.taskEvents,taskKey(query),{signal:AbortSignal.any([until,tick])});}
        catch(error){if(!tick.aborted)throw error;}
      }
    }catch(error){
      signal.throwIfAborted();
      if(!timeout.aborted)throw error;
      return {...(task??{taskId:query.taskId,state:'unknown',exitCode:null,signal:null}),timedOut:true};
    }
  }
  private async activeTransfer(transferId:string,signal:AbortSignal){
    const info=await this.call('read_transfer',{transferId},signal) as TransferInfo;
    signal.throwIfAborted();
    if(['completed','cancelled','failed'].includes(info.state))throw new Error('传输任务已结束：'+info.state);
    return info;
  }
  private async invoke(name:McpToolName,args:any,signal:AbortSignal):Promise<unknown>{
    if(name==='bridge_status')return {appVersion:packageVersion};
    if(name==='wait_task')return this.waitTask(args,signal);
    if(name==='run_commands'){
      const {sessionIds,...command}=args;
      const results=await Promise.all(sessionIds.map(async(sessionId:string)=>{
        try{
          const result=await this.call('run_command',{...command,sessionId,sudo:false},signal) as BridgeCommandResult;
          return {sessionId,...result};
        }catch(error){signal.throwIfAborted();return {sessionId,error:errorMessage(error)};}
      }));
      return {results};
    }
    if(name==='pause_transfer'){
      const info=await this.activeTransfer(args.transferId,signal);
      if(info.direction==='server'||info.mode==='archive')throw new Error('仅普通上传和下载支持单项暂停或恢复');
      await this.call(name,args,signal);
      return this.call('read_transfer',{transferId:args.transferId},signal);
    }
    if(name==='stop_transfers'){
      const results=[];
      for(const transferId of args.transferIds){
        signal.throwIfAborted();
        try{
          await this.activeTransfer(transferId,signal);
          await this.call('stop_transfer',{transferId},signal);
          results.push({transferId,cancelRequested:true});
        }catch(error){signal.throwIfAborted();results.push({transferId,cancelRequested:false,error:errorMessage(error)});}
      }
      return {results};
    }
    const value=await this.call(name,args,signal);
    if((name==='read_task'||name==='stop_task')&&(value as BridgeTaskResult).state==='exited')this.taskEvents.emit(taskKey(args));
    return value;
  }
  private async handle(request:IncomingMessage,response:ServerResponse){
    const reply=(status:number,body:unknown)=>{if(!response.destroyed){response.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});response.end(JSON.stringify(body));}};
    if(request.headers.authorization!=='Bearer '+this.token||request.headers.origin||request.headers.host!==`127.0.0.1:${this.port}`){reply(403,{error:'MCP 访问未授权'});return;}
    if(request.method!=='POST'||request.url!=='/call'){reply(404,{error:'不支持的 MCP 路径'});return;}
    const busy=()=>reply(429,{error:'MCP 操作过多，请稍后重试'});
    if(this.active.size>=waitLimit+operationLimit+controlReserve)return busy();
    const controller=new AbortController();this.active.set(controller,'pending');
    const cancel=()=>controller.abort();response.once('close',cancel);
    try{
      const chunks:Buffer[]=[];let bytes=0;
      for await(const chunk of request){bytes+=chunk.length;if(bytes>256*1024)throw new Error('MCP 请求过大');chunks.push(chunk);}
      controller.signal.throwIfAborted();
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));const call=parseMcpCall(body.tool,body.arguments);
      const group=call.name==='wait_transfer'||call.name==='wait_task'?'wait':'operation';
      const control=['bridge_status','list_sessions','list_transfers','read_transfer','pause_transfer','stop_transfer','stop_transfers'].includes(call.name);
      const limit=group==='wait'?waitLimit:operationLimit+(control?controlReserve:0);
      if([...this.active.values()].filter(value=>value===group).length>=limit)return busy();
      this.active.set(controller,group);
      const value=await this.invoke(call.name,call.args,controller.signal);
      controller.signal.throwIfAborted();
      const report=body.codex;
      if(this.config?.args.length===2&&typeof report?.version==='string'&&/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(report.version)&&typeof report.paths==='string'&&/^[a-f0-9]{64}$/.test(report.paths)){
        this.lastCodex={version:report.version,pathMatch:report.paths===adapterPaths(this.config.command,this.config.args[0],this.config.args[1]),observedAt:Date.now()};
      }
      reply(200,{value});
    }catch(error){reply(400,{error:error instanceof Error?error.message:'MCP 操作失败'});}
    finally{response.removeListener('close',cancel);this.active.delete(controller);}
  }
  private async close(){
    this.lastCodex=undefined;
    clearInterval(this.maintenance);this.maintenance=undefined;
    const server=this.server;this.server=undefined;this.token='';
    for(const controller of this.active.keys())controller.abort();
    if(server){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
    await this.disconnected();
  }
  async stop(){await this.changes.catch(()=>{});await this.close();}
}
