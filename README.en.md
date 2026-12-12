# Codex Desktop Bridge (`codex-bridge`)

[简体中文](README.md) · **English**

Zero-dependency local MCP plugin for **Google Antigravity** to collaborate directly with live **OpenAI Codex Desktop** sessions per workspace on Windows—without `thread-store conflict` write locks, without shell quoting bugs, and **without blocking your chat while waiting for Codex**.

## Features

- **Cross-Machine & DingTalk Image Transfer (`v1.5.0`)**: `codex_ask` and `agy_ask` accept `images` (`dataBase64` / `path`) to materialize images directly on the receiver machine over MCP/SSH; the DingTalk gateway also downloads incoming DM/rich-text images and forwards their local paths.
- **Bidirectional Mode: Codex → Antigravity Live-Window Inbox (`v1.3.0`)**: Adds `agy-mcp-server.mjs` and the `/agy-inbox` skill so Codex Desktop can call `agy_ask` to message an open Antigravity live window with **zero idle LLM token consumption**, targeting by `sessionId` / `cwd` / `label` locally or over Tailscale SSH.
- **Remote SSH Passthrough (`v1.2.1`)**: Run Antigravity (Machine A) and Codex Desktop (Machine B) on separate Windows machines over Tailscale/LAN. With `--ssh-target <user>@<tailscale-ip>` (or `CODEX_BRIDGE_SSH_TARGET`) and `dist/run.cmd` (auto-detecting bundled `dist/node.exe`, `%ProgramFiles%\nodejs\node.exe`, or `node`), `wait_command` (including `--wait` timeout follow-ups) automatically preserves `ssh -o BatchMode=yes` and `--ssh-target` for non-blocking remote background waits.
- **Non-Blocking Chat While Waiting (`v1.1.0`)**:
  - `codex_ask` defaults to a **3-second short wait** (instant answers return right away; longer Codex turns return `status: "queued"` + a ready-to-run `wait_command` without locking the chat).
  - Antigravity runs `node dist/mcp-server.mjs --wait ...` as a lightweight read-only background task (`WaitMsBeforeAsync: 500`, zero LLM token overhead, up to 10 min wait), freeing the chat immediately and waking up automatically when Codex completes.
- **Live Desktop Co-piloting**: Enqueues prompts directly into open Codex Desktop threads via `codex.exe queue --thread <uuid>` and reads replies read-only from `~/.codex/sessions/.../*.jsonl` (supports rotated `<threadId>_<segmentUuid>.jsonl` segments and automatic live rollover switching while waiting).
- **Per-Workspace Isolation & Multi-Thread Concurrency**: Maps each project directory (`cwd`) to its own Codex Desktop thread in a machine-local `threads.json` (gitignored). Multiple projects/threads run concurrently without blocking each other.
- **Session Title Discovery**: Reads `~/.codex/session_index.jsonl` so `codex_list_threads` shows human-readable conversation names (`threadName`) alongside workspace paths and UUIDs.
- **Idempotent In-Flight Guard**: Tracks pending `request_id` per thread to prevent accidental duplicate sends.
- **Zero External Dependencies**: Pure Node.js ESM (`Node.js >= 20`).

## Quick Install (Windows PowerShell)

```powershell
git clone https://github.com/Funny-niice/codex-bridge.git "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
```

Then open a **new session** in Antigravity (or check **Customizations → Installed** to verify `Codex Desktop Bridge` is enabled).

## MCP Tools & Background Watcher

| Tool / CLI | Purpose |
| :--- | :--- |
| `codex_ask` | Queue a message to the workspace's bound Codex Desktop thread (defaults to 3s short wait; returns `queued` + `wait_command` if still running) |
| `codex_wait` | Read-only check (`timeoutSeconds: 0`) or synchronous wait for a queued `request_id` without resending |
| `codex_list_threads` | Show saved `threads.json` bindings and discover recent Codex Desktop sessions with `threadName` |
| `codex_bind_thread` | Bind or update a workspace directory (`cwd`) to a Codex Desktop `threadId` |
| `codex_unbind_thread` | Remove a workspace binding |
| `node dist/mcp-server.mjs --wait ...` | Standalone read-only watcher (default `600s`) for zero-token Antigravity background tasks |

## Usage

1. Keep the target project's conversation open in **Codex Desktop**.
2. In Antigravity, ask naturally (or trigger `/codex-collab`):
   - *"List and bind the Codex Desktop session for this project"*
   - *"Ask Codex to review my current changes without editing files"* — Antigravity backgrounds the watcher so you can keep chatting while Codex works.
3. To sync updates on another computer later, simply run `git pull` inside `%USERPROFILE%\.gemini\config\plugins\codex-bridge`—your local `threads.json` is gitignored and preserved.

## Environment Variables & Remote SSH Mode (Optional)

- `CODEX_HOME`: Override default `~/.codex` directory.
- `CODEX_EXE`: Override auto-detected `codex.exe` path (on Windows, checks `~/.codex/bin/codex.exe` first to avoid OpenSSH `WindowsApps` `spawn EPERM`, then falls back to `Get-AppxPackage OpenAI.Codex`).
- `--ssh-target <user>@<tailscale-ip>` (or `CODEX_BRIDGE_SSH_TARGET`): Remote SSH passthrough mode when Antigravity and Codex Desktop run on separate Windows machines (e.g., over Tailscale). Example `mcp_config.json` on Machine A:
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

## Bidirectional Mode: Codex → Antigravity Live-Window Inbox (`v1.3.0`)

Allows **Codex Desktop** to send messages directly to an open **Google Antigravity** live conversation and wait for replies, with **zero idle LLM token consumption**.

1. **Arm / pause the inbox in Antigravity**:
   - Start: Run `/agy-inbox` or say *"开启收件箱监听"* in the target window (0-token idle wait).
   - Pause / resume: Say *"停止收件箱监听"* / *"继续监听"*.
   - Multi-window targeting: Codex can target by `sessionId`, `cwd`, or `label` (optional when only one session is active).
2. **Register `agy_bridge` in Codex's `~/.codex/config.toml` (local)**:
   ```toml
   [mcp_servers.agy_bridge]
   command = 'C:\Users\<your-user>\.gemini\config\plugins\codex-bridge\dist\agy-run.cmd'
   args = []
   startup_timeout_sec = 30
   tool_timeout_sec = 300
   ```
3. **Cross-machine Tailscale SSH mode** (Codex on Machine B, Antigravity on Machine A):
   ```toml
   [mcp_servers.agy_bridge_remote]
   command = "ssh"
   args = [
     "-o", "BatchMode=yes",
     "-o", "ServerAliveInterval=30",
     "<user>@<tailscale-ip>",
     "C:\\Users\\<machine-a-user>\\.gemini\\config\\plugins\\codex-bridge\\dist\\agy-run.cmd"
   ]
   startup_timeout_sec = 30
   tool_timeout_sec = 300
   ```
4. **MCP tools exposed to Codex**: `agy_list_sessions`, `agy_ask`, `agy_wait` (`agy_ask` accepts `callbackCodexThread` for non-blocking 3s wait + automatic `codex.exe queue` wakeup on reply).
5. **Optional env & tests**:
   - `AGY_BRIDGE_DIR`: Override the inbox state/queue directory (default `%USERPROFILE%\.gemini\agy-bridge`).
   - Run tests: `node --test test/test_agy_bridge.mjs`.

## Optional: DingTalk Stream Gateway (`v1.4.0`)

Connects mobile/desktop DingTalk to both Codex Desktop and Antigravity live windows over DingTalk **Stream mode** (no public IP required; core MCP servers remain zero-dependency):

1. Copy `dingtalk/.env.example` to `dingtalk/.env` and fill in `DINGTALK_CLIENT_ID` and `DINGTALK_CLIENT_SECRET`.
2. Double-click `dingtalk\start.cmd` (runs `npm install` automatically on first launch).
3. DingTalk commands: `/list`, `/codex <prompt>`, `/agy <prompt>`, `/help` (also supports sending images directly in DM or rich-text messages).
