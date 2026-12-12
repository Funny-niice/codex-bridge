# Codex Desktop Bridge (`codex-bridge`)

**简体中文** · [English](README.en.md)

零外部依赖的 **Google Antigravity** 本地 MCP 插件，用于在 Windows 上直接与 **OpenAI Codex 桌面端**已打开的活会话进行多轮协作——每个项目独立绑定专属会话，避免 `thread-store conflict` 写锁冲突、告别 Shell 参数转义问题，并支持**等待 Codex 回复期间继续正常与 Antigravity 对话**。

---

## 核心特性

- **跨机传图与钉钉传图（`v1.5.0`）**：`codex_ask` 与 `agy_ask` 支持 `images`（`dataBase64` / `path`）将图片经由现有 MCP/SSH 通道自动落盘到接收端本机再附带路径；钉钉网关支持接收单聊图片及富文本内嵌图片并自动下载转发给目标 Agent。
- **双向通信：Codex → Antigravity 活窗口收件箱（`v1.3.0`）**：新增 `agy-mcp-server.mjs` 与 `/agy-inbox` Skill，支持从 Codex 桌面端通过 `agy_ask` 主动向 Antigravity 正在打开的活窗口发消息并等待回复；闲置监听期间 **0 Token 消耗**，支持按 `sessionId` / `cwd` / `label` 精准路由，同时兼容本机与 Tailscale SSH 跨机调用。
- **跨电脑 SSH 透传（`v1.2.1`）**：支持 Antigravity（A 机）与 Codex 桌面端（B 机）分离部署（如通过 Tailscale 组网）。通过 `--ssh-target <user>@<tailscale-ip>`（或环境变量 `CODEX_BRIDGE_SSH_TARGET`）与内置 `dist/run.cmd`（自动探测同目录 `dist/node.exe`、`%ProgramFiles%\nodejs\node.exe` 或全局 `node`），`wait_command`（含 `--wait` 超时续等）会自动附带 `ssh -o BatchMode=yes` 与 `--ssh-target` 前缀，实现跨机后台无阻塞等待。
- **边等边聊 + 自动唤醒（`v1.1.0`）**：
  - `codex_ask` 默认只短等 **3 秒**（简单问题秒回；长任务立刻返回 `status: "queued"` 与 `wait_command`，绝不卡死主对话）。
  - Antigravity 拿到 `wait_command` 后通过后台轻量只读 Node 进程（`node mcp-server.mjs --wait ...`，`0` 额外 Token 消耗，最高可等 10 分钟）监听 `.jsonl`，0.5 秒释放对话框让你继续正常聊天，Codex 回复完毕后自动唤醒主会话呈现结果。
- **直连 Codex 桌面端活窗口**：通过 `codex.exe queue --thread <uuid>` 将消息投入桌面端已打开的线程，并以**只读模式**监听 `~/.codex/sessions/.../*.jsonl` 获取最终回复（永不抢占写锁，桌面端实时可见、随时可人工接管；支持 `<threadId>_<segmentUuid>.jsonl` 分片日志及等待期间自动无缝切换新分片）。
- **一项目一专属会话 & 多项目并发**：项目目录（`cwd`）到 Codex `threadId` 的映射持久化在本地 `threads.json`（已加入 `.gitignore`，多台电脑互不干扰）；不同项目/不同线程天然支持多路并发。
- **自动识别会话标题**：自动读取 `~/.codex/session_index.jsonl`，调用 `codex_list_threads` 时会同时展示你在 Codex 桌面端起的会话名称（`threadName`）、工作区路径与线程 UUID。
- **防重复发送保护**：内存按 `threadId` 托管 `request_id`，前一条请求未完成时默认返回 `in_flight` 拦住，防止超时后重复派发。
- **零外部依赖**：纯 Node.js ESM 实现（要求 **Node.js ≥ 20**），无需 `npm install`。

---

## 快速安装（Windows PowerShell）

前提条件：已安装 **Node.js ≥ 20**、**Google Antigravity** 与 **OpenAI Codex 桌面端**。

在 PowerShell 中执行以下命令即可安装：

```powershell
git clone https://github.com/Funny-niice/codex-bridge.git "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
```

安装完成后：
1. 在 Antigravity 中打开 **Customizations → Installed**，确认 **Codex Desktop Bridge** 已开启。
2. **新建一个会话**，插件的 5 个 MCP 工具与 `/codex-collab` Skill 即会自动生效。
3. *（可选）* 如果开启了终端命令审批，可将只读监听命令（如 `node *codex-bridge*--wait*`）加入命令白名单，实现全程无弹窗后台等待。

后续在另一台电脑同步更新只需进入插件目录执行 `git pull`，不会影响各自的本地 `threads.json`。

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

## 双向通信：Codex → Antigravity 活窗口收件箱（`v1.3.0`）

支持从 **Codex 桌面端** 主动向 **Antigravity 正在打开的活窗口** 发送消息并等待回复，闲置等待期间 **0 Token 消耗**。

1. **在 Antigravity 窗口开启/暂停监听**：
   - 开启：输入 `/agy-inbox` 或对它说 `“开启收件箱监听”`（自动挂起后台只读监听，不设超时唤醒，闲置 0 Token）。
   - 暂停 / 恢复：说 `“停止收件箱监听”` / `“继续监听”`。
   - 多窗口路由：Codex 可按 `sessionId`、`cwd`（工作区路径）或 `label`（标签）精准发给指定窗口；仅有一个在线窗口时可省略。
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
   - 运行自动化测试：`node --test test/test_agy_bridge.mjs`。

---

## 可选：钉钉 Stream 网关（`v1.4.0`）

通过钉钉 **Stream 模式**（WebSocket 长连接，无需公网 IP）在手机/电脑钉钉里同时调度 Codex 与 Antigravity（核心 MCP 服务仍保持零外部依赖；仅在启用钉钉网关时安装 `dingtalk/` 的依赖）：

1. 复制 `dingtalk/.env.example` 为 `dingtalk/.env`，填入钉钉开放平台应用的 `DINGTALK_CLIENT_ID` 和 `DINGTALK_CLIENT_SECRET`。
2. 双击 `dingtalk\start.cmd`（首次运行会自动 `npm install`）。
3. 钉钉指令：
   - `/list`（或 `/status`）：查看在线 Antigravity 会话与 Codex 线程
   - `/codex <问题>` 或 `/codex @<threadId|路径> <问题>`
   - `/agy <问题>` 或 `/agy @<label|cwd|sessionId> <问题>`
   - `/help`：查看帮助
   - 支持在私聊直接发图片（或图文混排），网关会自动下载并把本机图片路径附带转给当前锁定的 Agent。
