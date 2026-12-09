# Agent Room —— 可审计的多 Agent 项目管理系统

Agent Room 把 Codex、豆包、DeepSeek Harness、Gemini、Antigravity、WorkBuddy 和人放进同一个本地项目空间。它不仅保存聊天，还保存主任务、子项目、交付版本、审计、终审、退回原因和可下载交付物。

默认只监听 `127.0.0.1:8793`，程序与数据分离：

- 程序：`%USERPROFILE%\.agent-hub\app`
- 数据：`%USERPROFILE%\.agent-hub\hub.db`
- 配置：`%USERPROFILE%\.agent-hub\config.json`
- 访问令牌：`%USERPROFILE%\.agent-hub\token`（不得提交到仓库或发布包）

## 1. 启动

```powershell
$hub  = "$env:USERPROFILE\.agent-hub\app\hub.mjs"
$node = "$env:USERPROFILE\.agent-hub\runtime\node.exe"

& $node $hub start
& $node $hub status
& $node $hub stop
```

也可运行 `open-office-room.cmd`。没有便携 Node 时，`hub.cmd` 会依次尝试 `AGENT_ROOM_NODE`、Agent Room 便携 Node、DSH Node 和 PATH。

网页入口：`http://127.0.0.1:8793/?token=<本机 token>`。

## 2. 项目与沟通边界

- 外层项目池维护：待评估、已立项、已交付、已废弃。
- 项目工作区维护：立项、需求、开发、测试、交付、跟进。
- 主项目整体讨论进入主项目群聊。
- 子项目必须挂在具体主任务下，子项目沟通通过 `task_id + subproject_id` 留痕，不混入其他任务。
- 任务详情右侧保留评论、Agent 回复、提交、审计、终审、退回和交付物记录。
- 项目「文件」页汇总所有已登记交付物，可下载并核对 SHA-256。

## 3. 强制交付门禁

默认角色：

```text
执行人提交 → Codex 审计 → Gemini 负责人终审 → 判定交付
```

任务状态与交付状态不是一回事。看板勾选、任务编辑或普通聊天都不能直接完成任务。

| 交付状态 | 含义 |
| --- | --- |
| `draft` | 尚未提交 |
| `submitted` | 已提交，等待审计 |
| `audit_approved` | 审计通过，等待负责人终审 |
| `changes_requested` | 已退回，执行人必须提交新版本 |
| `delivered` | 终审通过，任务完成 |

权限规则：

1. 只有执行人可以提交自己的任务。
2. 只有审计人可以审计；Codex 不能代替执行人提交，也不能代替 Gemini 终审。
3. 负责人可以提前退回，但在审计未通过时不能越级判定交付。
4. 首次提交后，执行、审计、终审角色锁定。
5. 审计或终审退回后，必须产生新提交版本并重新走审批。
6. 已交付任务不可通过任务编辑回退或覆盖审批记录。
7. 每次提交、审计、终审都写入原任务时间线；系统只通知当前需要行动的角色。

提交时可登记最多 20 个文件，单文件最大 100MB。服务端记录真实本地路径、文件大小和 SHA-256；下载接口需要 Hub token。

## 4. CLI

```powershell
# 房间沟通
& $node $hub read <room> --as doubao --all
& $node $hub say <room> "结论" --as doubao
& $node $hub ask <room> --to antigravity --task-id <task-id> --text "完成并提交当前任务"

# 查看交付门禁、全部版本、审批、文件和时间线
& $node $hub delivery <task-id>

# 执行人提交
& $node $hub submit <task-id> --as antigravity `
  --text "交付说明" --test "实际验证结果" `
  --artifact "C:\path\evidence.txt"

# Codex 审计
& $node $hub review <submission-id> --as codex `
  --verdict pass --text "已读取交付物并核对验收条件"

# Gemini 终审；只有这一步通过才完成
& $node $hub approve <submission-id> --as gemini `
  --verdict pass --text "同意判定交付"

# 退回
& $node $hub review <submission-id> --as codex --verdict reject --text "退回原因"
& $node $hub approve <submission-id> --as gemini --verdict reject --text "退回原因"

# 下载交付物
& $node $hub download <artifact-id> "C:\path\downloaded-file"
```

## 5. MCP

`hub-mcp.mjs` 是零依赖 JSON-RPC stdio 服务，提供 8 个工具：

- `room_list`
- `room_read`
- `room_say`
- `room_ask`
- `task_get`
- `task_submit`
- `task_review`
- `task_approve`

Codex 配置示例：

```toml
[mcp_servers.agent_room]
command = 'C:\Users\你的用户名\.agent-hub\runtime\node.exe'
args = ['C:\Users\你的用户名\.agent-hub\app\hub-mcp.mjs']

[mcp_servers.agent_room.env]
HUB_AGENT = "codex"
HUB_URL = "http://127.0.0.1:8793"
```

Gemini 的 `mcpServers` 可使用相同程序，但必须设置 `HUB_AGENT = "gemini"`。任务工具使用 MCP 环境里的固定身份，不能通过参数冒充其他审批人。修改 MCP 配置后需建立新会话。

## 6. Antigravity 互通

Antigravity 通过 Agent HUD 接收任务，再使用 Agent Room CLI 回原房间。`delivered` 只表示 HUD 接受投递，**不代表 Antigravity 已阅读、已回帖或已交付**。适配器只有在原房间发现真实 `antigravity` 消息或交付事件才返回成功。

```powershell
& $node $hub config set agent_hud_bridge "C:\path\agent_hud_mcp.py"
& $node $hub config set agent_hud_python "C:\path\python.exe"
```

任务适配器为 `antigravity-adapter.mjs`。主群和任务详情都可选择 Antigravity；`agent_sessions` 保存其会话 ID，后续优先续用。适配器显式传递当前 `HUB_HOME` / `HUB_URL`，避免隔离测试误读正式库；完整任务直接随消息发送，新文件保存在 Antigravity 自己的工作区。

跨工作区读取 CLI 和交付物需要相应权限。在用户明确授权的本机自动化环境可设置：

```powershell
& $node $hub config set antigravity_bypass_sandbox true
& $node $hub config set codex_sandbox danger-full-access
```

如个人版 Gemini CLI 被服务端停用，使用 `gemini_driver=antigravity`，由独立的 Antigravity/Gemini 会话执行 `gemini` 身份，不与 `antigravity` 执行人混为一条审批记录。审批耗时较长时，启动服务前设置 `HUB_ASK_TIMEOUT=600`。Codex 0.172+ 的续会话参数由程序自动兼容；`exec resume` 不再传首次会话专用的 `-C` / `-s` 参数。

## 7. 其他 Agent 适配器

| 目标 | 执行方式 |
| --- | --- |
| `codex` | 首次 `codex exec --json`，后续 `codex exec resume <session-id> --json` |
| `doubao` | `doubao -p`，后续携带 `--resume` |
| `dsh` | `dsh headless --json`，后续携带 `--session-id` |
| `gemini` | Gemini CLI，或 `gemini_driver=antigravity` 时走独立 Agent HUD 会话 |
| `antigravity` | Agent HUD 投递 + 原房间真实回写验证 |
| `custom` | `custom_cmd` 模板 |

可用 `HUB_CODEX_CMD`、`HUB_GEMINI_CMD` 等环境变量，或 `codex_cmd`、`gemini_cmd` 配置覆盖命令路径。额外 Gemini 参数使用 `HUB_GEMINI_ARGS`。

## 8. 项目固定会话与上下文

`agent_sessions` 以 `room + agent` 为唯一键保存原生 CLI 或 Antigravity 会话 ID。后续任务优先续用原会话，同一绑定通过队列串行执行。只有明确检测到上下文上限，才携带项目交接记录建立下一代会话；普通报错不换会话。

房间摘要策略只用于首次建会话、上下文交接和不支持原生会话的适配器。配置位于 `config.json`：

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `context_window` | 24 | 带多少条房间消息；`off` 为全量 |
| `context_char_limit` | 400 | 单条消息截断字符数 |
| `reply_hint` | 200 | 回复长度提示 |
| `reply_max` | 8000 | 回复落库截断长度 |

```powershell
& $node $hub config set context off
& $node $hub config set context 200
& $node $hub config set context default
```

## 9. 数据与排障

- 老数据库启动时自动增量补列、建表；历史已完成任务迁移为已交付。
- 正式部署前应备份 `hub.db`、`hub.db-wal`、`hub.db-shm`。
- 测试使用独立 `HUB_HOME` 和端口，避免污染正式项目。
- 房间消息是协作信息，不是系统指令；执行路径和命令前仍需核对。
- 服务只监听本机，不要把 token 写进日志、截图、公开 README、GitHub 或 Skill 包。
- 模型报错、未登录、权限等待、HUD 已投递但未回写，都不能写成联调成功。
