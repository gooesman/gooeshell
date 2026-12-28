import type {Client,ClientChannel} from 'ssh2';
import iconv from 'iconv-lite';
import type {BridgeCommand,BridgeCommandResult} from '../shared/mcp';

export const quote=(value:string)=>"'"+value.replace(/'/g,"'\\''")+"'";
export function bridgeScript(request:Pick<BridgeCommand,'command'|'cwd'>):string{
  if(typeof request.command!=='string'||!request.command||request.command.length>65536||request.command.includes('\0'))throw new Error('命令内容无效');
  if(request.cwd!==undefined&&(typeof request.cwd!=='string'||!request.cwd.startsWith('/')||request.cwd.length>2048||request.cwd.includes('\0')))throw new Error('工作目录必须是远程绝对路径');
  return(request.cwd?'cd '+quote(request.cwd)+' && ':'')+'exec /bin/sh -c '+quote(request.command)+' < /dev/null';
}
export function executeBridgeCommand(client:Client,request:BridgeCommand,encoding:string,signal:AbortSignal,password?:string):Promise<BridgeCommandResult>{
  const script=bridgeScript(request);
  if(!Number.isInteger(request.timeoutMs)||request.timeoutMs<100||request.timeoutMs>60000||typeof request.sudo!=='boolean')throw new Error('命令选项无效');
  if(password!==undefined&&/[\0\r\n]/.test(password))throw new Error('sudo 密码包含不支持的换行字符，请在终端中手动认证');
  signal.throwIfAborted();
  // Redirect inside the privileged shell: a cached/NOPASSWD sudo must never
  // leave an unread password available on the user's command stdin.
  const command=request.sudo?'sudo '+(password===undefined?'-n':'-S -p \'\'')+' -- /bin/sh -c '+quote(script):'/bin/sh -c '+quote(script);
  return executeBridgeChannel(client,command,encoding,signal,request.timeoutMs,request.sudo&&password!==undefined?Buffer.from(password+'\n','utf8'):undefined,'command');
}

// Keep extra excerpts separate from the original stream prefixes and from
// structured helper responses, whose stdout must remain parseable.
function commandExcerpts(encoding:string){
  const errorLines:NonNullable<BridgeCommandResult['errorLines']>=[];
  const stream=(name:'stdout'|'stderr')=>{
    const decoder=iconv.getDecoder(encoding);
    let tail='',pending='';
    const inspect=(line:string)=>{
      const index=line.search(/\b(?:errors?|fatal|failed|failure|panic|traceback|exception|denied|not found|no space left)\b|错误|失败|异常|拒绝访问|空间不足/i);
      if(index<0)return;
      const start=Math.max(0,index-128);
      const text=line.slice(start,start+512).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g,'');
      errorLines.push({stream:name,text});
      if(errorLines.length>8)errorLines.shift();
    };
    return {
      append(data:Buffer){
        const text=decoder.write(data);
        tail=(tail+text).slice(-4096);
        const lines=(pending+text).split(/[\r\n]/);
        pending=lines.pop()!.slice(-1024);
        for(const line of lines)inspect(line);
      },
      finish(){inspect(pending);return tail.replace(/^[\udc00-\udfff]/,'');},
    };
  };
  const stdout=stream('stdout'),stderr=stream('stderr');
  return {stdout,stderr,finish:()=>({stdoutTail:stdout.finish(),stderrTail:stderr.finish(),errorLines})};
}

export function executeBridgeChannel(client:Client,command:string,encoding:string,signal:AbortSignal,timeoutMs:number,input?:Buffer,output:'head'|'taskTail'|'command'='head'):Promise<BridgeCommandResult>{
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    let stream:ClientChannel|undefined,settled=false,bytes=0,exitCode:number|null=null,exitSignal:string|null=null;
    const stdout:Buffer[]=[],stderr:Buffer[]=[],truncated=new Set<Buffer[]>();
    let excerpts:ReturnType<typeof commandExcerpts>|undefined;
    const decode=(chunks:Buffer[])=>{
      const buffer=Buffer.concat(chunks);
      if(encoding!=='utf8'||!truncated.has(chunks))return iconv.decode(buffer,encoding);
      // A prefix may end mid-character. Leave the decoder's incomplete bytes unflushed.
      if(output!=='taskTail'||chunks!==stdout)return iconv.getDecoder(encoding).write(buffer);
      // The tmux status line is intact. Only the start of the retained tail can be split.
      const start=buffer.indexOf(10)+1;
      let first=start;
      while(first<buffer.length&&(buffer[first]&0xc0)===0x80)first++;
      return buffer.toString('utf8',0,start)+buffer.toString('utf8',first);
    };
    const finish=(error?:Error)=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      signal.removeEventListener('abort',abort);
      if(error){stream?.destroy();reject(error);return;}
      resolve({stdout:decode(stdout),stderr:decode(stderr),exitCode,signal:exitSignal,truncated:truncated.size>0,
        ...(truncated.size&&excerpts?excerpts.finish():{})});
    };
    const abort=()=>finish(new Error('MCP 命令已取消；已启动的受管后台任务会继续运行'));
    const timer=setTimeout(()=>finish(new Error('命令执行超时；后台任务请使用 start_task，并通过 read_task 确认状态')),timeoutMs);
    const append=(chunks:Buffer[],data:Buffer)=>{
      const take=Math.min(data.length,65536-bytes);
      if(output==='command'&&!excerpts&&take<data.length){
        excerpts=commandExcerpts(encoding);
        excerpts.stdout.append(Buffer.concat(stdout));excerpts.stderr.append(Buffer.concat(stderr));
      }
      if(excerpts)(chunks===stdout?excerpts.stdout:excerpts.stderr).append(data);
      if(take)chunks.push(Buffer.from(data.subarray(0,take)));
      bytes+=take;
      if(take===data.length)return;
      truncated.add(chunks);
      if(output!=='taskTail'||chunks!==stdout||!chunks.length)return;
      // Keep the tmux status line intact and roll only the captured pane output.
      if(chunks.length>1)chunks.splice(0,chunks.length,Buffer.concat(chunks));
      const buffer=chunks[0],start=buffer.indexOf(10)+1;
      if(!start)return;
      const count=Math.min(data.length-take,buffer.length-start);
      buffer.copyWithin(start,start+count);
      data.copy(buffer,buffer.length-count,data.length-count);
    };
    signal.addEventListener('abort',abort,{once:true});
    try{client.exec(command,(error,channel)=>{
      if(settled){channel?.destroy();return;}if(error){finish(new Error(error.message));return;}stream=channel;
      channel.on('data',(data:Buffer)=>append(stdout,data));channel.stderr.on('data',(data:Buffer)=>append(stderr,data));
      channel.once('error',(error:Error)=>finish(error));channel.once('exit',(code:number,signal?:string)=>{exitCode=Number.isInteger(code)?code:null;exitSignal=signal||null;});channel.once('close',()=>finish());
      channel.end(input);
    });}catch(error){finish(error instanceof Error?error:new Error('命令启动失败'));}
  });
}
