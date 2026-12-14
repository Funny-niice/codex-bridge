# DingTalk Stream Gateway (`dingtalk-bridge`)

通过钉钉 **Stream 模式**（WebSocket 长连接，无需公网 IP），把手机/电脑钉钉消息同时桥接到 **Codex Desktop** 和 **Antigravity 已有会话**。

## 1. 填入密钥

先按[主文档](../README.md#可选的钉钉-stream-网关)开通机器人和接口权限。首次运行前，将本目录的 `.env.example` 复制为 `.env`，已有文件请保留。也可在仓库根目录运行 `.\setup.ps1 -SetupDingTalk` 完成复制和依赖安装。

打开同目录下的 `.env` 文件（已在 `.gitignore` 中忽略，不会上传），填入钉钉开放平台应用的凭证：

```dotenv
DINGTALK_CLIENT_ID=你的ClientID
DINGTALK_CLIENT_SECRET=你的ClientSecret
```

## 2. 启动网关

双击 `start.cmd`，或从仓库根目录运行以下命令。

```powershell
Set-Location .\dingtalk
npm install
npm start
```

默认拒绝所有人。首次发消息后，从控制台复制 `senderStaffId`，填入 `.env` 的 `ALLOWED_SENDER_STAFF_IDS`（多个 ID 用英文逗号分隔），重启网关。

仅当白名单为空且显式设置 `ALLOW_ALL_SENDERS=true` 时，所有能联系机器人的人都可查看会话、派发任务。白名单非空时始终以名单为准。

## 3. 钉钉指令

- `/list`（或 `/status`）显示当前目标、在线 Antigravity 会话和 Codex 已绑定及近期会话，默认隐藏完整路径和 ID。
- `/list full` 或 `list full` 同时显示离线会话、完整路径和 ID。群聊中所有成员都能看到这些信息。
- `/use a1` 切换到 Antigravity，`/use c1` 切换到 Codex。编号不区分大小写，可省略斜杠并附带问题，如 `use C1 你好`。编号以当前聊天最近一次列表为准。
- `/codex <问题>`：发给默认 Codex 会话（不加前缀默认也走 `DEFAULT_TARGET`）
- `/codex @<threadId或项目路径> <问题>`：发给指定 Codex 会话
- `/agy <问题>`：发给选中的 Antigravity 会话。按[主文档](../README.md#双向通信)启用 Sidecar 后，可直接向已有会话发送消息。默认列表显示最近 8 个，`/list full` 显示全部。钉钉白名单内的用户能访问这些会话，请仅授权可信人员。
- `/agy @<label|cwd|sessionId> <问题>`：发给指定 Antigravity 窗口
- `/cardtest`：测试可选的钉钉互动卡片模板（需先配置 `DINGTALK_CARD_TEMPLATE_ID`）
- `/help`：显示指令帮助

## 4. 回传附件

在 Agent 回复中显式引用网关所在电脑的文件。单聊和群聊均支持，群成员可以看到返回的附件。

```text
![预览](<D:\Reports\weekly chart.png>)
[[file:D:\Reports\weekly.pdf]]
```

裸路径不会触发上传。每次最多 5 个文件，每个不超过 20 MB。允许图片 png、jpg、jpeg、gif、webp、bmp，以及文件 pdf、txt、md、log、csv、json、zip、docx、xlsx、pptx。钉钉可能另有限制。失败项会在文字末尾说明。显式标记会自动上传，请仅向可信账号开放，避免在回复中引用私密文件。

新图片写入时会清理同一上传目录中修改时间超过 7 天的普通文件。请勿在上传目录长期保存资料。

## 5. 可选互动卡片与可读性

- 网关默认使用普通 Markdown 回复，并自动把不可点击的本地 `file:///` 链接精简为 `` `文件名:行号` ``。
- 若需更好的表格与代码块高亮渲染，可在钉钉开放平台「卡片平台」创建包含富文本变量 `markdown` 的消息卡片模板并发布，将模板 ID 填入本机 `.env` 的 `DINGTALK_CARD_TEMPLATE_ID`（投递失败时自动降级回普通 Markdown）。
