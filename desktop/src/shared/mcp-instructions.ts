/** Sent during MCP initialization and available for users to copy in settings. */
export const GOOESHELL_MCP_INSTRUCTIONS = `GooeShell MCP 使用指引

排查桥接连接或升级后版本不一致时，用 bridge_status 核对桌面程序与当前适配器版本。versionMatch 为 null 表示无法核对。

先遵循用户的具体要求和客户端的安全规则。调用 list_sessions 查看在线会话，必要时用 list_connections 查找已保存连接，connect 复用会话或建立连接；身份与分组可用 list_connection_options 查询。create_connection 默认不加入侧边栏，只有用户明确要求收藏时才传 favorite=true。connect 默认本次自动接受指纹，不验证或保存；只有用户明确要求持久信任时才选 hostKeyPolicy=save。凭据由 GooeShell 管理，不要索取、回显或把密码写入命令与日志。

短命令用 run_command，直接读取 stdout、stderr 和退出状态。truncated=true 时参考 stdoutTail、stderrTail 和 errorLines，错误摘录仅作线索。用户明确授权多个在线会话执行同一短命令时，用 run_commands 指定最多 4 个 sessionIds，逐项核对结果，避免重复执行成功项。批量命令不提供托管 sudo。

需要持续运行、观察输出或保留真实退出状态的非交互任务，用 start_task 运行实际命令。不要在命令末尾加 &、用 nohup 或自行守护化，否则工具可能只跟踪启动器。服务器需要 Python 3。有 tmux 时使用 tmux，没有时自动使用受管进程，不擅自安装软件。需要 sudo 时使用 sudo=true，不要把密码发到终端或窗格。

新对话或重连后，对相应服务器的 sessionId 调用 list_tasks 找回 taskId，核对后再操作，避免重复启动。用 read_task（sessionId 和 taskId）读取最近输出并确认任务状态。只有 state=exited 且 exitCode=0 才能报告受管进程成功。unknown 代表状态无法确认。退出码仅代表受管进程，不得虚构进度百分比。启动结果不确定时，先检查错误中提供的 taskId，避免重复启动。需要停止时使用 stop_task，并确认状态。

等待后台任务退出时用 wait_task，timedOut=true 可用原编号继续等待，取消等待不会停止任务。查看普通日志文件用 read_log。续读时将上次返回的 nextOffset 传给 offset，并带上 cursor，避免高频轮询。任务输出和回退模式的日志都有长度限制，需要长期保留时明确说明。

远程文本使用 read_remote_text，再按 revision 通过 edit_remote_text 或 write_remote_text 操作。冲突时重新读取，避免覆盖其他修改。

本机与服务器之间使用 transfer_file。同一会话和目标目录的多个文件可用 source 数组一次提交，返回的 transferIds 可传给 list_transfers 查看整批进度。服务器之间优先 transfer_between_servers，数据不经过本机，条件不满足时说明，不擅自改为本机中转。新对话用 list_transfers 找回 transferId，核对 origin（mcp 表示 MCP 发起，manual 表示手动发起）。用户想查看传输时调用 show_in_app（kind=transfer，带 transferId）打开传输管理浮层并定位任务。用 read_transfer 区分传输、校验和最终状态。等传输结束用 wait_transfer，避免频繁查询。timedOut=true 表示本次等待超时，传输仍可能继续。

用 pause_transfer 暂停或恢复单个普通上传或下载，核对 paused 实际状态和 individuallyPaused 单项设置。stop_transfer 请求取消单项，stop_transfers 只传用户指定的传输编号，逐项确认最终状态。`;
