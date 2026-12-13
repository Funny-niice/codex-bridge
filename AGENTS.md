# AGENTS.md — codex-bridge

本文件只保留当前最新状态与长期有效的常驻规则，控制在 8–10 KB（约 100–130 行）以内；逐日迭代历史通过 `git log` 追溯，不在此累积流水账。

## 1. 当前状态与部署边界
- **源码仓库**：`d:\CodexProject\Agent-bridge`（远端 `https://github.com/Funny-niice/codex-bridge`，`main` 分支，当前 `plugin.json` 版本 `1.7.0`）。
- **实际运行插件目录**：Antigravity 加载的是 `%USERPROFILE%\.gemini\config\plugins\codex-bridge`，而不是本源码仓库。修改并推送后，需在插件目录执行 `git pull`（或运行 `manage.cmd` 菜单 5）才会生效。
- **独立运行时状态目录**（在仓库外，升级/重装插件不会丢失）：
  - `%USERPROFILE%\.gemini\codex-bridge\threads.json`：项目目录到 Codex `threadId` 的绑定（可用 `CODEX_BRIDGE_STATE_DIR` 覆盖）。
  - `%USERPROFILE%\.gemini\agy-bridge\`：Antigravity 0-token 收件箱状态（`sessions/`、`queues/`、`uploads/`）。
  - `dingtalk/.env`、`dingtalk/.state.json`：钉钉网关本地凭据与路由状态（已 gitignore）。

## 2. 技术方向与目录入口
- **核心零依赖**：`dist/` 全部使用 **Node.js ≥ 20** 原生 ESM（`.mjs`），不引入第三方依赖；仅可选的 `dingtalk/` 子目录依赖 `dingtalk-stream`。
- **目录结构**：
  - `dist/mcp-server.mjs`：Antigravity → Codex Desktop 的 `codex_bridge` MCP 服务。
  - `dist/agy-mcp-server.mjs`：Codex → Antigravity 活窗口的 `agy_bridge` 0-token 收件箱 MCP 服务。
  - `dist/shared.mjs`：共用模块（MCP stdio framing、`codex.exe` 解析与队列发送、图片落地/魔数校验、7 天上传清理）。
  - `dist/doctor.mjs`：本机环境与配置自检。
  - `dist/run.cmd`、`dist/agy-run.cmd`：MCP 启动包装脚本。
  - `dingtalk/`：可选钉钉 Stream 网关（`src/index.mjs`、`src/router.mjs`、`start.cmd`、`test/test_router.mjs`）。
  - `setup.ps1`、`manage.cmd`、`manage.ps1`、`remote.ps1`：Windows 安装/修复、交互菜单与 SSH 远程机器管理。
  - `skills/codex-collab/SKILL.md`、`skills/agy-inbox/SKILL.md`：配套 Skill 说明。
  - `test/`：自动化测试（`test_codex_bridge.mjs`、`test_agy_bridge.mjs`、`test_setup.mjs`）。

## 3. 长期兼容与工程规则
- **入口路径与工具契约稳定**：不要随意重命名或移动 `dist/run.cmd`、`dist/agy-run.cmd`、`dist/mcp-server.mjs`、`dist/agy-mcp-server.mjs`，也不要破坏既有 MCP 工具名与核心参数（`codex_ask`/`codex_wait`/`codex_list_threads`/`codex_bind_thread`/`codex_unbind_thread`、`agy_ask`/`agy_wait`/`agy_list_sessions`/`agy_reply`）；用户 `~/.codex/config.toml` 与远端 SSH 插件直接引用这些路径。
- **Windows PowerShell 5.1 兼容**：所有 `.ps1` 脚本必须兼容 Windows PowerShell 5.1；含中文的 `.ps1` 保存为 **UTF-8 with BOM**；读取 UTF-8 JSON 时显式指定 `-Encoding UTF8`。
- **批处理编码约定**：所有 `.cmd` 文件保持**纯 ASCII** 与 **CRLF**（`.gitattributes` 已配置 `*.cmd -text`），中文交互界面统一放在 `.ps1` 中，避免 `cmd.exe` 下 UTF-8 乱码断行。
- **SSH 远程输出清洗**：通过 Windows `sshd` 执行远程命令时，输出可能残留结尾双引号，须统一清理（参考 `remote.ps1` 中 `Invoke-Ssh`）。
- **发版策略**：不主动创建 GitHub Releases，仅维护 `main` 分支与必要 git tag。

## 4. 安全与隐私红线
- 严禁向仓库提交任何真实凭据、密钥、`staffId`、Webhook、私网/Tailscale IP 或本地状态文件（`dingtalk/.env`、`dingtalk/.state.json`、`threads.json`、`dingtalk/uploads/` 等均已 gitignore）。
- 钉钉网关必须维持**默认拒绝**策略：未配置 `ALLOWED_SENDER_STAFF_IDS` 时拒绝所有发件人，除非显式设置 `ALLOW_ALL_SENDERS=true`。
- 不得弱化图片/附件的扩展名白名单、大小上限及 base64 魔数校验。

## 5. 常用验证命令
- 全量测试：`npm test`（执行 `node --test`，覆盖 `test/` 与 `dingtalk/test/`，当前共 30 项用例）。
- 环境自检：`npm run doctor`（执行 `node dist/doctor.mjs`）。
- PowerShell 语法检查（修改 `.ps1` 后必跑）：
  ```powershell
  $e=$null; [System.Management.Automation.Language.Parser]::ParseFile('.\setup.ps1',[ref]$null,[ref]$e) | Out-Null; $e
  ```

## 6. 已知未决边界（按需处理，勿顺手重构）
- `dingtalk/src/router.mjs` 的回复附件解析未屏蔽敏感目录（如 `~/.codex`、`~/.ssh`、`dingtalk/`），在多人群聊场景启用前需收紧。
- `dingtalk/src/index.mjs` 的图片下载与 `sessionWebhook` 回复 `fetch` 尚未加 `AbortSignal.timeout`；`/list` 为串行查询而非并发。
- `dist/agy-mcp-server.mjs` 未自动恢复异常强杀留下的 0 字节 `.lock` 文件；`dist/mcp-server.mjs` 的 `saveBindings` 临时文件未加随机后缀及 Windows `EPERM` 重试。
- 钉钉无斜杠 `use <N>` 在英文句子（如 `"use 2 spaces"`）下可能误触发。
- `manage.ps1` 与 `remote.ps1` 暂无自动化测试覆盖。
