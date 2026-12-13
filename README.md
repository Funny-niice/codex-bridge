# Codex Desktop Bridge (`codex-bridge`)

**简体中文** · [English](README.en.md)

**仅支持 Windows**。需要 Node.js ≥ 20、Codex Desktop 和 Google Antigravity。

零外部依赖的 **Google Antigravity** 本地 MCP 插件，用于在 Windows 上直接与 **OpenAI Codex 桌面端**已打开的活会话进行多轮协作——每个项目独立绑定专属会话，避免 `thread-store conflict` 写锁冲突、告别 Shell 参数转义问题，并支持**等待 Codex 回复期间继续正常与 Antigravity 对话**。

## 快速开始

### 方式一：管理工具（推荐）

下载 [manage.cmd](manage.cmd) 后双击运行。没有安装过时，它会自动克隆到 Antigravity 插件目录并完成注册；装好之后，在插件目录双击 `manage.cmd` 打开菜单：

```powershell
curl.exe -L -o "$env:TEMP\manage.cmd" https://raw.githubusercontent.com/Funny-niice/codex-bridge/main/manage.cmd; & "$env:TEMP\manage.cmd"
```

| 菜单 | 作用 |
| :--- | :--- |
| 1. 检查 | 运行 `doctor` 自检 |
| 2. 安装/修复 | 注册或修复 `agy_bridge`；已配置钉钉时更新依赖；已有 `~/.codex/bin/codex.exe` 时刷新副本 |
| 3. 配置钉钉 | 生成 `dingtalk/.env`、安装依赖，用记事本打开填写后自动复查 |
| 4. 启动钉钉 | 在新窗口启动钉钉网关 |
| 5. 更新 | `git pull` 到最新版并自动修复 |
| 6. 卸载 | 停止相关进程、移除注册（自动备份），可选清除状态、删除插件目录 |
| 7. 远程机器 | 添加/移除通过 SSH 连接的另一台电脑，见[跨机 SSH 模式](#可选环境变量与跨机-ssh-模式) |

也可以带参数直接执行：`manage.cmd doctor|install|repair|dingtalk|start|update|uninstall|remote`。

### 方式二：命令行

首次安装时，在 PowerShell 中克隆到 Antigravity 插件目录。已有仓库可直接进入仓库根目录，从第三行开始。

```powershell
git clone https://github.com/Funny-niice/codex-bridge.git "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
Set-Location "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
.\setup.ps1 -RegisterAgyBridge
npm run doctor
```

[setup.ps1](setup.ps1) 支持 Windows PowerShell 5.1，每次运行最后都会自检。无参数时只检查环境。可按需组合以下开关。

- `-RegisterAgyBridge` 在修改已有 `~/.codex/config.toml` 前创建带时间戳的备份，追加指向本仓库的收件箱配置。已有同名配置时保留原路径。
- `-CopyCodexExe` 在 SSH 无法启动 WindowsApps 中的 Codex 时，将程序复制到 `~/.codex/bin`。再次运行此开关会覆盖旧副本。自检按文件大小和修改时间判断是否需要更新。
- `-SetupDingTalk` 仅在缺失时创建 `dingtalk/.env`，并安装网关依赖。核心服务无需安装依赖。

在 Antigravity 的 **Customizations → Installed** 确认插件已启用，打开新会话。重启 Codex 后可调用收件箱工具。用 `npm run doctor` 复查环境，`npm test` 运行全部测试。

---

## 核心特性

- **跨机传图与钉钉传图**：`codex_ask` 与 `agy_ask` 支持 `images`（`dataBase64` / `path`）将图片经由现有 MCP/SSH 通道自动落盘到接收端本机再附带路径；钉钉网关支持接收单聊图片及富文本内嵌图片并自动下载转发给目标 Agent。
- **Codex → Antigravity** 支持通过 [Sidecar](#双向通信) 向已有会话发消息，兼容本机和 SSH。
- **跨电脑 SSH 透传**：支持 Antigravity（A 机）与 Codex 桌面端（B 机）分离部署（如通过 Tailscale 组网）。通过 `--ssh-target <user>@<tailscale-ip>`（或环境变量 `CODEX_BRIDGE_SSH_TARGET`）与内置 `dist/run.cmd`（自动探测同目录 `dist/node.exe`、`%ProgramFiles%\nodejs\node.exe` 或全局 `node`），`wait_command`（含 `--wait` 超时续等）会自动附带 `ssh -o BatchMode=yes` 与 `--ssh-target` 前缀，实现跨机后台无阻塞等待。
- **边等边聊 + 自动唤醒**：
  - `codex_ask` 默认只短等 **3 秒**（简单问题秒回；长任务立刻返回 `status: "queued"` 与 `wait_command`，绝不卡死主对话）。
  - Antigravity 拿到 `wait_command` 后通过后台轻量只读 Node 进程（`node mcp-server.mjs --wait ...`，`0` 额外 Token 消耗，最高可等 10 分钟）监听 `.jsonl`，0.5 秒释放对话框让你继续正常聊天，Codex 回复完毕后自动唤醒主会话呈现结果。
- **直连 Codex 桌面端活窗口**：通过 `codex.exe queue --thread <uuid>` 将消息投入桌面端已打开的线程，并以**只读模式**监听 `~/.codex/sessions/.../*.jsonl` 获取最终回复（永不抢占写锁，桌面端实时可见、随时可人工接管；支持 `<threadId>_<segmentUuid>.jsonl` 分片日志及等待期间自动无缝切换新分片）。
- **一项目一专属会话 & 多项目并发**：项目目录（`cwd`）到 Codex `threadId` 的映射持久化在本地 `threads.json`（独立于插件安装目录）；不同项目/不同线程天然支持多路并发。
- **自动识别会话标题**：自动读取 `~/.codex/session_index.jsonl`，调用 `codex_list_threads` 时会同时展示你在 Codex 桌面端起的会话名称（`threadName`）、工作区路径与线程 UUID。
- **防重复发送保护**：内存按 `threadId` 托管 `request_id`，前一条请求未完成时默认返回 `in_flight` 拦住，防止超时后重复派发。
- **零外部依赖**：纯 Node.js ESM 实现（要求 **Node.js ≥ 20**），无需 `npm install`。

---

## 提供的 5 个 MCP 工具 + 后台监听模式

| 工具 / 命令 | 用途 |
| :--- | :--- |
| `codex_ask` | 按工作区路径（或显式 `threadId`）向对应的 Codex 桌面端会话发消息；默认短等 `3s`，未完成则立刻返回 `queued` 和 `wait_command`（可传 `timeoutSeconds` 覆盖，最大 `150`） |
| `codex_wait` | 只读查询或等待指定 `request_id`（传 `timeoutSeconds: 0` 可立即秒查状态） |
| `codex_list_threads` | 查看 `threads.json` 中已保存的项目绑定，并扫描 `~/.codex/sessions/` 发现近期会话（含 `threadName`） |
| `codex_bind_thread` | 将指定项目目录（`cwd`）绑定或更新到某个 Codex 桌面端 `threadId` |
| `codex_unbind_thread` | 移除指定项目目录的绑定关系 |
| `node dist/mcp-server.mjs --wait ...` | 独立只读后台监听模式（默认等 `600s`），用于 Antigravity 后台任务零 Token 等待并自动唤醒 |

---

## 使用方式

1. 保持 **Codex 桌面端**中目标项目的协作会话处于打开状态。
2. 在 Antigravity 中打开对应项目，直接用自然语言对话（或输入 `/codex-collab` 触发）：
   - **首次绑定项目**：`“列出当前项目可用的 Codex 桌面端会话并帮我绑定”`
   - **发起协作（不阻塞聊天）**：`“让 Codex 审查一下当前改动，先不要修改文件”` —— 发完后你可以继续跟 Antigravity 聊别的事，Codex 回完会自动通知。
   - **秒查状态**：`“Codex 回复了吗？”`

> **注意**：不要对 Codex 桌面端已经打开的线程直接运行 `codex exec resume`，否则会触发 `thread-store conflict: already has an active writer`。

---

## 可选环境变量与跨机 SSH 模式

**推荐用 `manage.cmd` 菜单“7. 远程机器”添加另一台电脑**（对应脚本 [remote.ps1](remote.ps1)）。前提：对方已安装 codex-bridge，本机能用 ssh 免密登录对方（如通过 Tailscale）。输入 `用户名@IP` 和名称（如 `serena`）后，它会：

1. 测试 ssh 免密登录，确认对方已安装并显示对方版本（比本机旧时提示更新）。
2. 生成本机 Antigravity 插件 `plugins\codex-bridge-<名称>`，让本机 Antigravity 调用对方的 Codex。
3. 可选：在本机 Codex 的 `config.toml` 添加 `[mcp_servers.agy_bridge_<名称>]`（修改前备份），让本机 Codex 给对方的 Antigravity 收件箱发消息。

“移除”会删除上述两处配置。对方插件路径含空格时暂不支持。下面是手动配置说明。

- `CODEX_BRIDGE_STATE_DIR` 指定项目绑定目录。默认保存到 `%USERPROFILE%\.gemini\codex-bridge\threads.json`。首次读取时若新文件不存在，优先复制当前插件目录的旧文件，其次查找默认插件安装目录。原文件保留。卸载前先运行 `npm run doctor` 验证迁移，并单独备份 `dingtalk/.env`。
- `CODEX_HOME`：自定义 Codex 数据目录（默认 `~/.codex`）。
- `CODEX_EXE`：手动指定 `codex.exe` 路径（默认在 Windows 上优先探测 `~/.codex/bin/codex.exe` 以避免 OpenSSH 下 `WindowsApps` 的 `spawn EPERM`，其次通过 `Get-AppxPackage OpenAI.Codex` 探测）。
- `--ssh-target <user>@<tailscale-ip>`（或环境变量 `CODEX_BRIDGE_SSH_TARGET`）：跨电脑 SSH 透传模式。当 Antigravity 与 Codex 桌面端运行在不同 Windows 电脑上时（如通过 Tailscale 组网），可在 A 机另建一个插件目录，配置 `mcp_config.json` 示例：
  ```json
  {
    "mcpServers": {
      "codex_bridge_remote": {
        "command": "ssh",
        "args": [
          "-o", "BatchMode=yes",
          "-o", "ServerAliveInterval=30",
          "<user>@<tailscale-ip>",
          "<remote-path>\\dist\\run.cmd --ssh-target <user>@<tailscale-ip>"
        ],
        "tools": {
          "codex_ask": { "eager": true },
          "codex_wait": { "eager": true },
          "codex_list_threads": { "eager": true },
          "codex_bind_thread": { "eager": true },
          "codex_unbind_thread": { "eager": true }
        }
      }
    }
  }
  ```

---

## 双向通信

1. **一次启用 Antigravity Sidecar**。插件安装在 `~/.gemini/config/plugins/codex-bridge` 时，将以下内容合并到 `~/.gemini/config/config.json`，保留其他设置和已有的 `sidecars` 条目。需要 Windows 上的 Antigravity App 和可从 PATH 运行的 Node.js。

   ```json
   { "sidecars": { "codex-bridge/bridge": { "enabled": true } } }
   ```

   - 用 `npm run doctor` 查看连接状态。停用或卸载前将该项改为 `false`。单独注册 MCP 不会启用 Sidecar。
   - 启用后，每 10 秒发现应用可见的已有会话，无需手动监听。Codex 和获准的钉钉用户能以用户身份向这些会话发消息。请仅向可信用户开放。优先使用 `sessionId`，同名或同路径有多个在线会话时必须指定 ID。
   - 同一会话串行处理，最长等待 1 小时，结果在本机保留约 7 天。接收端通过本机 `agentapi` 发送，读取新增的 `transcript.jsonl` 确认回复。若中断或身份不明，先查原会话或用 `agy_wait` 查询，避免重发。Sidecar、MCP 和网关须使用相同的 `AGY_BRIDGE_DIR`。
2. **在本机 Codex 的 `~/.codex/config.toml` 中注册 `agy_bridge`**：
   ```toml
   [mcp_servers.agy_bridge]
   command = 'C:\Users\<你的用户名>\.gemini\config\plugins\codex-bridge\dist\agy-run.cmd'
   args = []
   startup_timeout_sec = 30
   tool_timeout_sec = 300
   ```
3. **跨电脑 Tailscale SSH 模式**（Codex 在 B 机，Antigravity 在 A 机）：
   ```toml
   [mcp_servers.agy_bridge_remote]
   command = "ssh"
   args = [
     "-o", "BatchMode=yes",
     "-o", "ServerAliveInterval=30",
     "<user>@<tailscale-ip>",
     "C:\\Users\\<A机用户名>\\.gemini\\config\\plugins\\codex-bridge\\dist\\agy-run.cmd"
   ]
   startup_timeout_sec = 30
   tool_timeout_sec = 300
   ```
4. **提供的 MCP 工具**：`agy_list_sessions`、`agy_ask`、`agy_wait`（`agy_ask` 支持传 `callbackCodexThread` 实现 3 秒短等 + 完成后自动通过 `codex.exe queue` 反向唤醒 Codex，不阻塞对话）。
5. **可选环境变量与测试**：
   - `AGY_BRIDGE_DIR`：自定义收件箱状态与队列目录（默认 `%USERPROFILE%\.gemini\agy-bridge`）。
   - 运行自动化测试：`npm test`。

---

## 可选的钉钉 Stream 网关

1. 在钉钉开放平台创建企业内部应用，启用机器人，选择 Stream 模式接收消息，发布应用并设置可用范围。群聊需将机器人加入目标群。
2. 申请**企业内机器人发送消息权限**，用于[单聊](https://dingtalk.apifox.cn/api-140273128)、[群聊](https://dingtalk.apifox.cn/api-140274320)和[下载机器人收到的文件](https://dingtalk.apifox.cn/api-140599627)。确认应用可调用[媒体上传](https://s.apifox.cn/apidoc/docs-site/467052/api-9093351)，企业内部应用通常默认开通。以应用控制台为准。
3. 运行 `.\setup.ps1 -SetupDingTalk`，在 `dingtalk/.env` 填入 `DINGTALK_CLIENT_ID` 和 `DINGTALK_CLIENT_SECRET`，启动 `dingtalk\start.cmd`。首次发消息后，从控制台复制 `senderStaffId` 到 `ALLOWED_SENDER_STAFF_IDS`（英文逗号分隔），重启网关。默认拒绝所有人。仅在白名单为空时，`ALLOW_ALL_SENDERS=true` 才允许所有能联系机器人的人调度本机 Agent。
4. 用 `/list` 查看会话，`/use 1` 切换，也可用 `/codex 问题`、`/agy 问题` 或 `/help`。网关可下载收到的图片并将本机路径传给 Agent。

### 回传附件

在 Agent 回复中显式引用网关所在电脑的文件。单聊和群聊均支持，群成员可以看到返回的附件。

```text
![预览](<D:\Reports\weekly chart.png>)
[[file:D:\Reports\weekly.pdf]]
```

裸路径不会触发上传。每次最多 5 个文件，每个不超过 20 MB。允许图片 png、jpg、jpeg、gif、webp、bmp，以及文件 pdf、txt、md、log、csv、json、zip、docx、xlsx、pptx。钉钉可能另有限制。失败项会在文字末尾说明。显式标记会自动上传，请仅向可信账号开放，避免在回复中引用私密文件。

新图片写入时会清理同一上传目录中修改时间超过 7 天的普通文件。请勿在上传目录长期保存资料。

## 从旧版本（1.5.0 及以前）升级

旧版没有 `manage.cmd` 和 `setup.ps1`，需要手动清理。先完全退出 Antigravity 和 Codex，关闭钉钉网关窗口，再按下表处理：

| 路径 | 内容 | 处理 |
| :--- | :--- | :--- |
| `%USERPROFILE%\.gemini\config\plugins\codex-bridge` | 旧插件本体，含项目绑定 `threads.json`、钉钉 `dingtalk\.env` / `.state.json` / `node_modules` | **删除**。要保留绑定，先把其中的 `threads.json` 复制到 `%USERPROFILE%\.gemini\codex-bridge\`；要保留钉钉配置，先备份 `dingtalk\.env` |
| `%USERPROFILE%\.gemini\config\plugins\codex-bridge-<名称>` | 手动建的远程 SSH 插件（如 `codex-bridge-serena`） | **删除**，重装后用菜单“7. 远程机器”重新添加 |
| `%USERPROFILE%\.gemini\agy-bridge` | 收件箱状态（会话注册、收发队列） | 含待发请求，停用 Sidecar 并确认队列为空后再清理 |
| `%USERPROFILE%\.codex\config.toml` 中的 `[mcp_servers.agy_bridge]`，以及手写的 `agy_bridge_remote` 等段 | Codex 侧注册 | 重装回原位置可保留；插件路径变了或不再使用就删掉该段（先备份） |
| `%USERPROFILE%\.codex\bin\codex.exe` | 为 SSH 场景复制的 Codex 副本 | 保留；`doctor` 提示过期时用 `setup.ps1 -CopyCodexExe` 刷新 |

`%USERPROFILE%\.gemini\codex-bridge`（新版的绑定目录）不属于旧版残留，保留即可。

一键清理（保留 Codex 注册和 `codex.exe` 副本）：

```powershell
$p = "$env:USERPROFILE\.gemini\config\plugins"
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'codex-bridge' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Get-ChildItem $p -Directory -Filter 'codex-bridge*' | Remove-Item -Recurse -Force
Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\agy-bridge" -ErrorAction SilentlyContinue
```

清理后按[快速开始](#快速开始)安装。

---

## 卸载 / 重装

最简单的方式：在插件目录运行 `manage.cmd`，选择“6. 卸载”（可同时删除插件目录），再按[快速开始](#快速开始)重新安装。下面是手动步骤。

1. 如有需要保留的源码改动，先提交并推送到自己的远端。单独备份 `dingtalk/.env` 到插件目录之外，切勿将密钥提交到 Git。运行 `npm run doctor` 确认绑定已迁移。钉钉的 `.env`、`.state.json` 和 `uploads/` 仍在 `dingtalk/`，需要保留的路由和图片也要备份。
2. 先禁用 Sidecar，再在待卸载的插件根目录运行 `.\setup.ps1 -Uninstall`。脚本在修改前备份 `config.toml`，移除 `[mcp_servers.agy_bridge]`，停止从本目录绝对路径启动的 Codex 等待和钉钉网关。保留插件目录和 `~/.codex/bin/codex.exe`。
3. 默认保留状态。仅当要清空数据时，才将上一步命令改为 `.\setup.ps1 -Uninstall -PurgeState`。脚本会先列出再删除收件箱目录（默认 `%USERPROFILE%\.gemini\agy-bridge`）、统一绑定目录和 `~/.codex/bridge-uploads`。环境变量覆盖也会生效。多个安装共用这些目录时会一起受影响。旧插件的 `threads.json` 如果仍在，下次读取可能再次迁移。
4. 关闭 Antigravity 和 Codex，离开并删除旧插件目录。按[快速开始](#快速开始)重新 `git clone`，进入新目录，运行 `.\setup.ps1 -RegisterAgyBridge`。需要钉钉时加 `-SetupDingTalk`，恢复备份的 `.env`。最后运行 `npm run doctor`。

如果安装时提示已有命令路径失效或指向其他安装，核对后可用 `.\setup.ps1 -RegisterAgyBridge -Force` 备份并仅替换 `command`。原有参数仍会保留，请先检查远程 SSH 配置。
