# GooeShell CLI

使用 `bridge-status` 检查当前 CLI 和桌面端版本是否一致。使用 `read-log --watch` 时，CLI 会同时传递游标与字节偏移，日志轮转或截断后按服务端返回的新位置继续。文件末尾暂时只写入半个 UTF-8 字符时，游标停在该字符之前，等写全再显示。

CLI 是运行中桌面程序的轻量客户端，与 MCP 共用桥接、参数校验、现有 SSH 会话、登录身份和 sudo 管理，不另建一套凭据或 SSH 实现。先在**设置 → AI 与 MCP**启用桥接，点击**复制 CLI 命令**。不需要安装 Node.js。

程序随附启动器：Windows 解压目录的 `resources/cli/gooeshell-cli.cmd`；macOS 应用内 `Contents/Resources/cli/gooeshell-cli`；Linux 程序目录的 `resources/cli/gooeshell-cli`。AppImage 需解包后使用内部启动器，不依赖临时挂载目录的长期路径。

在 PowerShell 中调用启动器，例如：

```powershell
& 'D:\Apps\GooeShell\resources\cli\gooeshell-cli.cmd' list-sessions
& 'D:\Apps\GooeShell\resources\cli\gooeshell-cli.cmd' --help
```

开发目录可使用 `npm run cli -- list-sessions`。也可将 `ELECTRON_RUN_AS_NODE=1` 仅设置在当前子进程环境，以内置 Electron 程序运行 `resources/app.asar/dist-main/main/cli.js`。

## 参数与结果

`操作 [JSON参数] [--watch]`，操作名支持连字符或下划线。没有 JSON 参数时使用空对象。`--bridge 文件` 可以选择一个指定的桥接描述文件；默认采用当前用户的 GooeShell 数据目录。描述文件包含本机访问令牌，勿复制到日志或分享。

macOS / Linux 的参数示例：

```sh
./gooeshell-cli list-connections
./gooeshell-cli connect '{"connectionId":"连接编号"}'
./gooeshell-cli run-command '{"sessionId":"会话编号","command":"uname -a","sudo":false}'
./gooeshell-cli run-commands '{"sessionIds":["会话甲","会话乙"],"command":"uname -a"}'
./gooeshell-cli start-task '{"sessionId":"会话编号","command":"journalctl -f --no-pager","sudo":true}'
./gooeshell-cli list-tasks '{"sessionId":"会话编号"}'
./gooeshell-cli read-task '{"sessionId":"会话编号","taskId":"任务编号"}' --watch
./gooeshell-cli wait-task '{"sessionId":"会话编号","taskId":"任务编号","timeoutMs":30000}'
./gooeshell-cli stop-task '{"sessionId":"会话编号","taskId":"任务编号"}'
./gooeshell-cli read-log '{"sessionId":"会话编号","path":"/var/log/app.log"}' --watch
./gooeshell-cli transfer-between-servers '{"sessionId":"源会话","targetSessionId":"目标会话","source":"/data/model.bin","destinationDir":"/srv/models","route":"auto"}'
./gooeshell-cli list-transfers
./gooeshell-cli wait-transfer '{"transferId":"传输编号","timeoutMs":30000}'
./gooeshell-cli read-transfer '{"transferId":"传输编号"}' --watch
./gooeshell-cli pause-transfer '{"transferId":"传输编号","paused":true}'
./gooeshell-cli pause-transfer '{"transferId":"传输编号","paused":false}'
./gooeshell-cli stop-transfer '{"transferId":"传输编号"}'
./gooeshell-cli stop-transfers '{"transferIds":["传输甲","传输乙"]}'
```

Windows 的命令行对 JSON 内双引号有不同的转义规则。可用 `@参数文件.json` 传参，避免嵌套转义；文件只填写普通工具参数，不填写密码。例如创建 `{ "sessionId": "会话编号", "command": "uname -a" }` 后运行：

```powershell
& 'D:\Apps\GooeShell\resources\cli\gooeshell-cli.cmd' run-command '@params.json'
```

标准输出是 JSON；`--watch` 每秒查询一次，逐条输出 NDJSON。日志 watch 将下一次偏移量与游标自动接上，不反复读取完整文件；任务 watch 读取最近终端滚动内容，可能重复出现。Ctrl+C 结束观察，不隐式停止远端后台任务；停止任务应调用 `stop-task`。

`run-command`、完成的 `read-task` 返回实际命令退出码；没有退出状态时退出码为 2。调用失败返回 1，取消客户端返回 130。传输启动只表示进入队列。`wait-transfer` 完成返回 0，失败或传输取消返回 1，等待超时返回 2。超时后可用同一编号继续等待。使用 `--help` 查看所有工具和参数说明，完整参数表见 [MCP](MCP.md)。

`run-commands` 在 1–4 个指定的在线会话并发执行同一短命令，不使用托管 sudo。按输入顺序查看 `results`。所有会话退出码均为 0 时 CLI 返回 0，有调用错误或非零退出码时返回 1，其余未能确认退出码时返回 2。单条或批量命令截断时，结合 `stdoutTail`、`stderrTail` 和 `errorLines` 核对输出。

`wait-task` 一次等待最多 50 秒，默认 30 秒，返回一个 JSON 对象。任务退出后返回实际退出码，超时或无法确认退出状态时返回 2。按 Ctrl+C 只取消等待，仍可用原任务编号继续。

`pause-transfer` 支持普通上传和下载。返回值的 `individuallyPaused` 表示单项设置，`paused` 表示实际状态。解除单项暂停不会恢复全局暂停的队列。`stop-transfers` 只取消明确列出的 1–100 个不同编号。有任一项请求未发出时返回 1。全部发出后返回 0，需再用 `list-transfers` 或 `wait-transfer` 确认最终状态。

## 体验与性能边界

长期 AI 会话适合复用 MCP stdio 进程；一次性脚本适合 CLI。CLI 省去 MCP 协议适配，但每次启动仍有进程和模块加载成本，不能保证比已预热的 MCP 更快。两者共用后端，所以不会因为换成 CLI 就自动提高远程传输带宽。
