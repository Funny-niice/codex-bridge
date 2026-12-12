---
name: agy-inbox
description: >-
  Enable the 0-token background inbox listener for this live Antigravity window
  so Codex (or DingTalk) can send messages to this exact conversation via
  agy_bridge. Trigger when the user says "/agy-inbox", "开启收件箱监听",
  "监听 Codex 消息", or "继续监听".
---

# Antigravity Live-Window Inbox (`agy-inbox`)

Keep this live Antigravity conversation reachable from Codex (`agy_bridge` MCP) with **zero idle token consumption**.

## 1. Start (or Re-arm) the Listener

Run the background listener using `run_command` with **`WaitMsBeforeAsync: 500`** and **DO NOT set `NotificationTimeoutSeconds`** (never set a timer or poll):

```powershell
node "$env:USERPROFILE\.gemini\config\plugins\codex-bridge\dist\agy-mcp-server.mjs" --listen --label "<short-label>"
```

- It automatically reads `$env:ANTIGRAVITY_CONVERSATION_ID` as the `sessionId`.
- If you have an active workspace, also pass `--cwd "<workspace-root>"` so Codex can match by workspace path.
- Once backgrounded, tell the user briefly that the inbox listener is active and end your turn (call no more tools).

## 2. Handle an Incoming Message

When the background listener exits and wakes you up with JSON containing `"event": "incoming_message"`:

1. Read `sessionId`, `requestId`, `from`, and `message`.
2. For DingTalk requests, attach only files the user asked to share using `![description](<absolute path>)` for local images or `[[file:absolute path]]` for files.
   Execute the requested task or answer the question using the full context of this conversation.
3. Write your final reply as UTF-8 text to a temporary file under `<Artifact Directory Path>\scratch\reply_<requestId>.txt` (using `write_file`), then deliver it with `run_command` (`WaitMsBeforeAsync: 5000`):
   ```powershell
   node "$env:USERPROFILE\.gemini\config\plugins\codex-bridge\dist\agy-mcp-server.mjs" --reply --session "<sessionId>" --request "<requestId>" --file "<temp-reply-path>"
   ```
   Remove the temporary reply file afterwards (`Remove-Item "<temp-reply-path>" -ErrorAction SilentlyContinue`).
4. Immediately re-arm `--listen` in the background (`WaitMsBeforeAsync: 500`, **no `NotificationTimeoutSeconds`**) and end your turn.
5. **Show full details in chat**: In your visible final message in this Antigravity window, always include:
   - The sender (`from`) and the **full incoming `message`**
   - The **full reply** you sent back via `--reply` (do not abbreviate it to just "replied")
   - A one-line confirmation that `--listen` is re-armed.

## 3. Stop / Pause Listening

When the user says `"停止收件箱监听"` or `"暂停监听"`:

- Cancel the running `--listen` background task via `manage_task(Action: "kill")` and confirm to the user that listening is paused.
