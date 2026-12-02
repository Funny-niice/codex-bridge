# Codex Desktop Bridge (`codex-bridge`)

**简体中文** · [English](README.en.md)

零外部依赖的 **Google Antigravity** 本地 MCP 插件，用于在 Windows 上直接与 **OpenAI Codex 桌面端**已打开的活会话进行多轮协作——每个项目独立绑定专属会话，避免 `thread-store conflict` 写锁冲突，彻底告别 Shell 参数转义问题。

---

## 核心特性

- **直连 Codex 桌面端活窗口**：通过 `codex.exe queue --thread <uuid>` 将消息投入桌面端已打开的线程，并以**只读模式**监听 `~/.codex/sessions/.../*.jsonl` 获取最终回复（永不抢占写锁，桌面端实时可见、随时可人工接管）。
- **一项目一专属会话**：项目目录（`cwd`）到 Codex `threadId` 的映射持久化在本地 `threads.json`（已加入 `.gitignore`，多台电脑互不干扰）。
- **自动识别会话标题**：自动读取 `~/.codex/session_index.jsonl`，调用 `codex_list_threads` 时会同时展示你在 Codex 桌面端起的会话名称（`threadName`）、工作区路径与线程 UUID。
- **超时幂等续等防重发**：内存托管当前线程的 `request_id`；若 Codex 思考/执行时间较长触发超时（默认 `120s`，上限 `150s`，确保在 Antigravity 180s MCP 限制内安全返回），通过 `codex_wait` 按同一 `request_id` 续等，绝不重复派发任务。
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

后续在另一台电脑同步更新只需进入插件目录执行 `git pull`，不会影响各自的本地 `threads.json`。

---

## 提供的 5 个 MCP 工具

| 工具名 | 用途 |
| :--- | :--- |
| `codex_ask` | 按工作区路径（或显式 `threadId`）向对应的 Codex 桌面端会话发送消息并等待回复 |
| `codex_wait` | 当 `codex_ask` 返回 `timeout` 或 `in_flight` 时，按同一 `request_id` 继续等待而不重发 |
| `codex_list_threads` | 查看 `threads.json` 中已保存的项目绑定，并扫描 `~/.codex/sessions/` 发现近期会话（含 `threadName`） |
| `codex_bind_thread` | 将指定项目目录（`cwd`）绑定或更新到某个 Codex 桌面端 `threadId` |
| `codex_unbind_thread` | 移除指定项目目录的绑定关系 |

---

## 使用方式

1. 保持 **Codex 桌面端**中目标项目的协作会话处于打开状态。
2. 在 Antigravity 中打开对应项目，直接用自然语言对话（或输入 `/codex-collab` 触发）：
   - **首次绑定项目**：`“列出当前项目可用的 Codex 桌面端会话并帮我绑定”`
   - **发起协作**：`“让 Codex 审查一下当前改动，先不要修改文件”`
   - **超时续等**：`“继续等待刚才超时的 Codex 回复”`

> **注意**：不要对 Codex 桌面端已经打开的线程直接运行 `codex exec resume`，否则会触发 `thread-store conflict: already has an active writer`。

---

## 可选环境变量

- `CODEX_HOME`：自定义 Codex 数据目录（默认 `~/.codex`）。
- `CODEX_EXE`：手动指定 `codex.exe` 路径（默认在 Windows 上自动通过 `Get-AppxPackage OpenAI.Codex` 探测）。
