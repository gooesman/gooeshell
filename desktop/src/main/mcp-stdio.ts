import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import type {CallToolResult,ServerNotification,ServerRequest} from '@modelcontextprotocol/sdk/types.js';
import type {RequestHandlerExtra} from '@modelcontextprotocol/sdk/shared/protocol.js';
import type {BridgeTaskResult} from '../shared/mcp';
import {mcpTools,packageVersion} from './mcp-tools';
import {adapterPaths,callBridge} from './bridge-client';
import {GOOESHELL_MCP_INSTRUCTIONS} from '../shared/mcp-instructions';

export async function start(file:string){
  if(!file)throw new Error('请从 GooeShell 的 MCP 设置复制接入配置');
  const server=new McpServer({name:'gooeshell',version:packageVersion},{instructions:GOOESHELL_MCP_INSTRUCTIONS});
  for(const [name,tool] of Object.entries(mcpTools)){
    server.registerTool(name,{description:tool.description,inputSchema:tool.schema,annotations:{readOnlyHint:tool.readOnly}},async(args:unknown,extra:RequestHandlerExtra<ServerRequest,ServerNotification>):Promise<CallToolResult>=>{
      try{
        const progressToken=name==='wait_task'?extra._meta?.progressToken:undefined;
        if(progressToken!==undefined)await extra.sendNotification({method:'notifications/progress',params:{progressToken,progress:0,message:'正在等待后台任务'}});
        const client=server.server.getClientVersion()?.name??'';
        const codex=/^(?:openai[-_ ])?codex(?:$|[-_ ])/i.test(client)?{version:packageVersion,paths:adapterPaths(process.execPath,__filename,file)}:undefined;
        const value=await callBridge(file,name,args,extra.signal,codex);
        if(progressToken!==undefined){
          const task=value as BridgeTaskResult&{timedOut:boolean};
          const message=task.timedOut?'本次等待超时':task.state==='exited'?'后台任务已退出，退出码 '+(task.exitCode??'未知'):'后台任务状态未知';
          await extra.sendNotification({method:'notifications/progress',params:{progressToken,progress:1,message}});
        }
        return{content:[{type:'text',text:JSON.stringify(value)}]};
      }catch(error){return{isError:true,content:[{type:'text',text:error instanceof Error&&'code' in error&&error.code==='ENOENT'?'请先打开 GooeShell 并启用 MCP 桥接':error instanceof Error?error.message:'MCP 操作失败'}]};}
    });
  }
  await server.connect(new StdioServerTransport());
}
if(require.main===module)void start(process.argv[2]).catch(error=>{console.error(error.message);process.exitCode=1;});
