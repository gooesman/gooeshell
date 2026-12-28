import path from 'node:path';
import {z} from 'zod';

export const packageVersion:string=require('../../package.json').version;

const connectionText=z.string().trim().min(1).max(255).regex(/^[^\x00-\x1f\x7f]+$/);
const transferPath = z.string().min(1).max(2048).refine(value => !value.includes('\0'), '路径不能包含 NUL 字符');
const commandOptions = {
  command:z.string().min(1).max(65536),cwd:z.string().max(2048).startsWith('/').optional(),
  timeoutMs:z.number().int().min(100).max(60000).default(30000),
};
const taskQuery = {
  sessionId:z.string().min(1).max(255),taskId:z.string().uuid(),tailLines:z.number().int().min(1).max(1000).default(200),
};
const waitTimeout=z.number().int().min(100).max(50000).default(30000);
// Windows considers \file absolute even though it depends on the current drive.
const localAbsolute = (value:string) => path.isAbsolute(value) && (process.platform !== 'win32' || path.parse(value).root.length > 1);
const connectionEndpoint=z.strictObject({
  host:connectionText,port:z.number().int().min(1).max(65535).default(22),username:connectionText.optional(),
  auth:z.enum(['password','key','agent']).default('password'),privateKeyPath:z.string().trim().min(1).max(2048).regex(/^[^\x00-\x1f\x7f]+$/).optional(),
  loginIdentityId:connectionText.optional(),rememberHost:z.boolean().default(true),
});

export const mcpTools = {
  list_connections: {
    description:'List saved GooeShell SSH connections and login identity names. Credentials remain in GooeShell.',
    schema:z.strictObject({}), readOnly:true,
  },
  list_sessions: {
    description:'List live SSH sessions. source=terminal belongs to the user; source=mcp is a background bridge connection.',
    schema:z.strictObject({}), readOnly:true,
  },
  list_connection_options: {
    description:'List saved connection groups and shared login identities (ID, name, username and whether a password is saved). No passwords or private keys are returned.',
    schema:z.strictObject({}),readOnly:true,
  },
  create_connection: {
    description:'Save a new SSH connection to GooeShell without connecting. It is not added to the sidebar unless the user explicitly requests it (favorite=true). Uses an existing shared login identity or a username and password/key/agent authentication. Never accepts passwords, passphrases or private key contents. Optional jumpHost uses the same rules. Call list_connection_options for identity and group IDs. Equivalent existing configurations are returned unchanged with created=false. Connection and host-key verification happen separately.',
    schema:connectionEndpoint.extend({name:connectionText.optional(),groupId:connectionText.optional(),icon:z.enum(['server','cloud','database','router','code','folder']).optional(),encoding:z.enum(['utf8','gb18030','big5']).default('utf8'),favorite:z.boolean().default(false),shellIntegration:z.boolean().default(false),jumpHost:connectionEndpoint.extend({name:connectionText.optional(),reuseConnection:z.boolean().default(true)}).optional()}),readOnly:false,
  },
  connect: {
    description:'Reuse an existing SSH session or connect a saved connection using its GooeShell credentials and jump host. autoReconnect can arm one reconnect only for new direct background sessions. It never replays commands. hostKeyPolicy defaults to once: automatically accept without verifying or saving the server and jump host fingerprints. Use save only when the user explicitly requests persistent trust; this accepts and saves the presented fingerprints, replacing previous values. Missing credentials must be handled in GooeShell; never ask for passwords through this tool.',
    schema:z.strictObject({connectionId:z.string().min(1).max(255),autoReconnect:z.boolean().optional(),hostKeyPolicy:z.enum(['once','save']).default('once')}), readOnly:false,
  },
  run_command: {
    description:'Run a short command in a fresh /bin/sh on an independent SSH channel. Use cwd for the working directory and sudo=true for GooeShell-managed credentials. Returns stdout, stderr and exit status. If truncated, check stdoutTail, stderrTail and heuristic errorLines. For longer work use start_task and wait_task. Never type credentials into terminal panes.',
    schema:z.strictObject({sessionId:z.string().min(1).max(255),...commandOptions,sudo:z.boolean().default(false)}), readOnly:false,
  },
  run_commands: {
    description:'Run the same short command concurrently on 1–4 distinct, explicitly authorized live SSH sessionIds. No managed sudo or automatic connections. Each results entry contains sessionId and the run_command result or an error in input order. Check every exitCode. Do not repeat successful commands after partial failure.',
    schema:z.strictObject({sessionIds:z.array(z.string().min(1).max(255)).min(1).max(4).refine(ids=>new Set(ids).size===ids.length),...commandOptions}),readOnly:false,
  },
  start_task: {
    description:'Start a managed non-interactive task using tmux when available or a supervised process otherwise. Requires Python 3. Run the actual command in the foreground without nohup, & or self-daemonization. sudo=true uses GooeShell-managed credentials. Tasks survive MCP or SSH disconnects. Use read_task with sessionId and taskId to check output and completion. If startup is uncertain, check the taskId in the error before retrying.',
    schema:z.strictObject({sessionId:z.string().min(1).max(255),command:z.string().min(1).max(65536),cwd:z.string().max(2048).startsWith('/').optional(),sudo:z.boolean().default(false)}),readOnly:false,
  },
  list_tasks: {
    description:'Find managed GooeShell tasks for this server and login after reconnecting or starting a new chat. Returns tasks with taskId, backend, state and exit information, plus truncated. Use read_task for output. No commands or logs are included.',
    schema:z.strictObject({sessionId:z.string().min(1).max(255)}),readOnly:true,
  },
  read_task: {
    description:'Read a managed task on the same server/login. Returns backend, running/finishing/exited/unknown, actual exitCode or signal when available, recent merged output and truncation. unknown means the supervisor disappeared without a result; never infer success. Output is limited, not a complete log; process backend exposes logPath with a bounded rolling log. Do not poll continuously.',
    schema:z.strictObject(taskQuery),readOnly:true,
  },
  wait_task: {
    description:'Wait for a managed task to exit or become unknown. Returns read_task fields and timedOut. Timeout (default 30000 ms, max 50000) or cancellation ends only this wait. Use the same IDs to continue waiting. Only state=exited and exitCode=0 confirms success.',
    schema:z.strictObject({...taskQuery,timeoutMs:waitTimeout}),readOnly:true,
  },
  stop_task: {
    description:'Stop a GooeShell-managed task by its taskId, targeting only its dedicated process group and waiting for actual completion. Elevated tasks require sudo permission to signal the group. Unknown tasks cannot be safely stopped. Older tmux tasks without managed cancellation must be stopped manually.',
    schema:z.strictObject({sessionId:z.string().min(1).max(255),taskId:z.string().uuid()}),readOnly:false,
  },
  read_log: {
    description:'Read a bounded UTF-8 log chunk from an absolute regular file path without sudo. Pass nextOffset as offset and reuse cursor on the next read. An incomplete character at EOF is deferred until more bytes arrive. A rotated or truncated file restarts at offset 0 with reset=true. Poll no faster than once per second.',
    schema:z.strictObject({sessionId:z.string().min(1).max(255),path:z.string().min(1).max(2048).startsWith('/'),offset:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),cursor:z.string().max(128).optional(),maxBytes:z.number().int().min(1).max(16384).default(16384)}),readOnly:true,
  },
  read_remote_text: {
    description:'Read a remote regular text file using the existing SSH/SFTP connection. Returns text, revision, encoding, BOM and line-ending metadata. Files larger than 2 MiB are previews and cannot be saved. Keep the revision and encoding for a subsequent edit. Does not use sudo.',
    schema:z.strictObject({sessionId:z.string().min(1).max(255),path:z.string().min(1).max(2048).startsWith('/'),encoding:z.enum(['utf8','utf8-bom','utf16le','utf16be','gb18030','big5']).optional()}),readOnly:true,
  },
  write_remote_text: {
    description:'Create or replace a remote regular text file using SSH/SFTP. For creation use expectedRevision="missing"; for replacement first read the file and provide its revision, encoding and BOM. A changed file is rejected. The entire MCP request is limited to 256 KiB. Does not use sudo.',
    schema:z.strictObject({sessionId:z.string().min(1).max(255),path:z.string().min(1).max(2048).startsWith('/'),text:z.string().max(2*1024*1024),encoding:z.enum(['utf8','utf8-bom','utf16le','utf16be','gb18030','big5']),bom:z.boolean().optional(),expectedRevision:z.union([z.literal('missing'),z.string().regex(/^v1:[a-f0-9]{64}$/)])}),readOnly:false,
  },
  edit_remote_text: {
    description:'Replace exactly one occurrence in an existing remote text file, preserving its detected encoding, BOM and other content. First read the file and supply its revision. Missing or repeated matches and changed files are rejected. Optional encoding is needed for non-UTF-8 files without a BOM. Does not use sudo.',
    schema:z.strictObject({sessionId:z.string().min(1).max(255),path:z.string().min(1).max(2048).startsWith('/'),expectedRevision:z.string().regex(/^v1:[a-f0-9]{64}$/),oldText:z.string().min(1).max(131072),newText:z.string().max(131072),encoding:z.enum(['utf8','utf8-bom','utf16le','utf16be','gb18030','big5']).optional()}),readOnly:false,
  },
  transfer_file: {
    description:'Start a local upload/download using GooeShell SFTP with resumable content verification. Use absolute source and destinationDir paths (drive or UNC on Windows, POSIX on the server), no sudo. Supply one source for transferId or up to 100 distinct sources as an array for transferIds in input order; use read_transfer/stop_transfer. This operation transfers data through this computer.',
    schema:z.strictObject({
      sessionId:z.string().min(1).max(255),direction:z.enum(['upload','download']),
      source:z.union([transferPath,z.array(transferPath).min(1).max(100)]),destinationDir:transferPath,
      resume:z.boolean().default(true),mode:z.enum(['direct','archive']).default('direct'),
    }).superRefine(({source,destinationDir,direction},ctx)=>{
      const upload=direction==='upload',sources=Array.isArray(source)?source:[source];
      if(!(upload?path.posix.isAbsolute:localAbsolute)(destinationDir))
        ctx.addIssue({code:'custom',path:['destinationDir'],message:'目标目录必须是绝对路径'});
      if(!sources.every(upload?localAbsolute:path.posix.isAbsolute))
        ctx.addIssue({code:'custom',path:['source'],message:'每个源路径都必须是绝对路径'});
      else if(sources.length>1){
        const keys=sources.map(value=>upload&&process.platform==='win32'?path.resolve(value).toLowerCase():path.posix.resolve(value));
        if(new Set(keys).size!==sources.length)ctx.addIssue({code:'custom',path:['source'],message:'批量传输的源路径不能重复'});
      }
    }),readOnly:false,
  },
  transfer_between_servers: {
    description:'Start server-to-server transfer without routing file payload through this computer. Requires two live Linux SSH sessions, Python 3, rsync, rrsync and OpenSSH tools. auto tries push then reverse pull reachability; pull means target initiates SSH to source. Installs a task-limited, expiring SSH public key and revokes it afterwards. Preserves remote partials, verifies full SHA-256 and never overwrites an existing final destination. Returns transferId; read_transfer reports progress/route/speed; stop_transfer cancels.',
    schema:z.strictObject({sessionId:z.string().min(1).max(255),targetSessionId:z.string().min(1).max(255),source:z.string().max(2048).startsWith('/'),destinationDir:z.string().max(2048).startsWith('/'),route:z.enum(['auto','push','pull']).default('auto')}),readOnly:false,
  },
  list_transfers: {
    description:'List active and recent transfers, newest first. Optional sessionId matches either server endpoint. Pass transferIds from a batch to get {transfers,missing,completed,failed,cancelled,active,done,total,bytesPerSecond}. Total bytes are null while sizes are unknown or records are missing.',
    schema:z.strictObject({sessionId:z.string().min(1).max(255).optional(),transferIds:z.array(z.string().uuid()).min(1).max(100).optional()}),readOnly:true,
  },
  read_transfer: {
    description:'Read transfer state, byte progress, bytesPerSecond and verification stage. Estimate remaining transfer seconds as (total-done)/bytesPerSecond when positive; verification takes additional time. Recent 200 tasks are kept while GooeShell is running.',
    schema:z.strictObject({transferId:z.string().uuid()}),readOnly:true,
  },
  wait_transfer: {
    description:'Wait for a transfer to complete, fail or be cancelled. Returns the current read_transfer snapshot and timedOut. Timeout (default 30000 ms, max 50000) or cancelling the wait leaves the transfer running. Check state for success. Use instead of repeated polling.',
    schema:z.strictObject({transferId:z.string().uuid(),timeoutMs:waitTimeout}),readOnly:true,
  },
  pause_transfer: {
    description:'Request pause (paused=true) or resume (false) of one direct upload or download. Returns read_transfer details. individuallyPaused is the per-transfer setting, paused is actual state. A globally paused queue stays paused. Archives and server-to-server transfers are unsupported.',
    schema:z.strictObject({transferId:z.string().uuid(),paused:z.boolean()}),readOnly:false,
  },
  stop_transfer: {
    description:'Cancel a transfer by transferId. Remote partials are retained for verification/resume. Use wait_transfer to confirm the final state; requesting cancellation alone does not prove that cleanup has finished.',
    schema:z.strictObject({transferId:z.string().uuid()}),readOnly:false,
  },
  stop_transfers: {
    description:'Request cancellation for 1–100 distinct explicit transferIds. Returns results in input order with cancelRequested and any error. Use list_transfers or wait_transfer to confirm final states. Never implicitly cancels the whole queue.',
    schema:z.strictObject({transferIds:z.array(z.string().uuid()).min(1).max(100).refine(ids=>new Set(ids).size===ids.length)}),readOnly:false,
  },
  show_in_app: {
    description:'When the user wants to see a file transfer, open the GooeShell transfer popover and focus the transferId. Use kind=transfer. requested=true only acknowledges the display request. Check read_transfer for the actual result.',
    schema:z.strictObject({
      kind:z.enum(['transfer'],{error:'show_in_app 仅支持 kind=transfer。AI 活动面板已移除，请通过 run_command 的返回值查看命令结果，用 read_task 查看后台任务，用 read_log 读取日志。'}),
      transferId:z.string().uuid(),
    }),readOnly:false,
  },
  bridge_status: {
    description:'Check the local GooeShell bridge and compare appVersion with adapterVersion without opening an SSH session. Older apps may report null for appVersion and versionMatch.',
    schema:z.strictObject({}),readOnly:true,
  },
};
export type McpToolName = keyof typeof mcpTools;
export function parseMcpCall(name:unknown,args:unknown):{name:McpToolName;args:any} {
  if(typeof name!=='string'||!Object.hasOwn(mcpTools,name))throw new Error('不支持的 MCP 操作');
  const tool=name as McpToolName;
  return{name:tool,args:mcpTools[tool].schema.parse(args)};
}
