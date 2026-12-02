import {promises as fs} from 'node:fs';
import {parseMcpCall} from './mcp-tools';

/** Shared transport for MCP and CLI. Re-read on every call after a GUI restart. */
export async function callBridge(file:string,name:string,args:unknown,signal:AbortSignal):Promise<unknown>{
  const call=parseMcpCall(name,args);
  let descriptor:any;
  try{descriptor=JSON.parse(await fs.readFile(file,'utf8'));}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')throw new Error('请先打开 GooeShell 并启用 MCP 桥接');throw error;}
  if(descriptor.enabled!==true||!Number.isInteger(descriptor.port)||descriptor.port<1||descriptor.port>65535||!/^[a-f0-9]{64}$/.test(descriptor.token))throw new Error('请先打开 GooeShell 并启用 MCP 桥接');
  const response=await fetch(`http://127.0.0.1:${descriptor.port}/call`,{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+descriptor.token},body:JSON.stringify({tool:call.name,arguments:call.args}),signal:AbortSignal.any([signal,AbortSignal.timeout(90000)])}).catch(error=>{
    if(error instanceof TypeError&&error.message==='fetch failed'){
      const code=(error.cause as NodeJS.ErrnoException|undefined)?.code;
      let reason='当前客户端无法访问这个端口';
      if(code==='ECONNREFUSED')reason='连接被拒绝';
      if(code==='ETIMEDOUT'||code==='UND_ERR_CONNECT_TIMEOUT')reason='连接超时';
      if(code==='EACCES'||code==='EPERM')reason='访问被拒绝';
      throw new Error(`无法连接 GooeShell MCP 桥接（本机端口 ${descriptor.port}）：${reason}。请在 GooeShell 的“设置 → AI 与 MCP”确认桥接已开启。如果只有 Codex 新对话连不上，请在运行 GooeShell 的电脑上打开 Codex 本机新对话。`,{cause:error});
    }
    throw error;
  });
  const result=await response.json() as {value?:unknown;error?:string};
  if(!response.ok)throw new Error(result.error||'桥接操作失败');
  return result.value;
}
