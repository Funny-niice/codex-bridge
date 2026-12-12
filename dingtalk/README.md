# DingTalk Stream Gateway (`dingtalk-bridge`)

通过钉钉 **Stream 模式**（WebSocket 长连接，无需公网 IP），把手机/电脑钉钉消息同时桥接到 **Codex Desktop** 和 **Antigravity 活窗口收件箱**。

## 1. 填入密钥

打开同目录下的 `.env` 文件（已在 `.gitignore` 中忽略，不会上传），填入钉钉开放平台应用的凭证：

```dotenv
DINGTALK_CLIENT_ID=你的ClientID
DINGTALK_CLIENT_SECRET=你的ClientSecret
```

## 2. 启动网关

双击 `start.cmd`，或命令行运行：

```powershell
cd D:\CodexProject\_shared\dingtalk-bridge
npm start
```

首次在钉钉里发一条消息后，控制台会打印你的 `senderStaffId=...`，建议填进 `.env` 的 `ALLOWED_SENDER_STAFF_IDS` 限制仅自己可用。

## 3. 钉钉指令

- `/list`（或 `/status`）：查看在线的 Antigravity 会话与已绑定的 Codex 线程
- `/codex <问题>`：发给默认 Codex 会话（不加前缀默认也走 `DEFAULT_TARGET`）
- `/codex @<threadId或项目路径> <问题>`：发给指定 Codex 会话
- `/agy <问题>`：发给当前在线的 Antigravity 活窗口（需先在该窗口开启 `/agy-inbox`）
- `/agy @<label|cwd|sessionId> <问题>`：发给指定 Antigravity 窗口
- `/help`：显示指令帮助
