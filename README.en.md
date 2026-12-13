# Codex Desktop Bridge (`codex-bridge`)

[简体中文](README.md) · **English**

**Windows only.** Requires Node.js 20 or later, Codex Desktop and Google Antigravity.

Zero-dependency local MCP plugin for **Google Antigravity** to collaborate directly with live **OpenAI Codex Desktop** sessions per workspace on Windows—without `thread-store conflict` write locks, without shell quoting bugs, and **without blocking your chat while waiting for Codex**.

## Quick start

### Option 1: management tool (recommended)

Download [manage.cmd](manage.cmd) and double-click it. If the plugin is not installed yet, it clones into the Antigravity plugin directory and registers everything; afterwards, double-click `manage.cmd` in the plugin directory to open the menu:

```powershell
curl.exe -L -o "$env:TEMP\manage.cmd" https://raw.githubusercontent.com/Funny-niice/codex-bridge/main/manage.cmd; & "$env:TEMP\manage.cmd"
```

Menu: 1 check (`doctor`), 2 install/repair, 3 configure DingTalk, 4 start the DingTalk gateway, 5 update (`git pull` + repair), 6 uninstall (optionally purge state and delete the plugin directory), 7 remote machines (add/remove another PC over SSH). Non-interactive: `manage.cmd doctor|install|repair|dingtalk|start|update|uninstall|remote`.

### Option 2: command line

Clone into the Antigravity plugin directory in PowerShell. For an existing checkout, start at line three from the repository root.

```powershell
git clone https://github.com/Funny-niice/codex-bridge.git "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
Set-Location "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
.\setup.ps1 -RegisterAgyBridge
npm run doctor
```

[setup.ps1](setup.ps1) supports Windows PowerShell 5.1 and runs diagnostics at the end. With no switches it only checks the environment. Combine switches as needed.

- `-RegisterAgyBridge` backs up an existing `~/.codex/config.toml` with a timestamp before adding the inbox command for this checkout. Existing registrations keep their original path.
- `-CopyCodexExe` copies the WindowsApps executable into `~/.codex/bin` for SSH use, replacing an existing copy. Diagnostics compare file size and modification time.
- `-SetupDingTalk` creates `dingtalk/.env` if missing and installs gateway dependencies. The core servers require no install.

Verify the plugin under **Customizations → Installed** in Antigravity and open a new session. Restart Codex to load the inbox tools. Run `npm run doctor` to check configuration again and `npm test` for all tests.

## Features

- **Cross-Machine & DingTalk Image Transfer**: `codex_ask` and `agy_ask` accept `images` (`dataBase64` / `path`) to materialize images directly on the receiver machine over MCP/SSH; the DingTalk gateway also downloads incoming DM/rich-text images and forwards their local paths.
- **Codex → Antigravity** supports [Sidecar](#bidirectional-mode) delivery to existing conversations locally or over SSH.
- **Remote SSH Passthrough**: Run Antigravity (Machine A) and Codex Desktop (Machine B) on separate Windows machines over Tailscale/LAN. With `--ssh-target <user>@<tailscale-ip>` (or `CODEX_BRIDGE_SSH_TARGET`) and `dist/run.cmd` (auto-detecting bundled `dist/node.exe`, `%ProgramFiles%\nodejs\node.exe`, or `node`), `wait_command` (including `--wait` timeout follow-ups) automatically preserves `ssh -o BatchMode=yes` and `--ssh-target` for non-blocking remote background waits.
- **Non-Blocking Chat While Waiting**:
  - `codex_ask` defaults to a **3-second short wait** (instant answers return right away; longer Codex turns return `status: "queued"` + a ready-to-run `wait_command` without locking the chat).
  - Antigravity runs `node dist/mcp-server.mjs --wait ...` as a lightweight read-only background task (`WaitMsBeforeAsync: 500`, zero LLM token overhead, up to 10 min wait), freeing the chat immediately and waking up automatically when Codex completes.
- **Live Desktop Co-piloting**: Enqueues prompts directly into open Codex Desktop threads via `codex.exe queue --thread <uuid>` and reads replies read-only from `~/.codex/sessions/.../*.jsonl` (supports rotated `<threadId>_<segmentUuid>.jsonl` segments and automatic live rollover switching while waiting).
- **Per-Workspace Isolation & Multi-Thread Concurrency**: Maps each project directory (`cwd`) to its own Codex Desktop thread in a machine-local `threads.json` (outside the plugin directory). Multiple projects/threads run concurrently without blocking each other.
- **Session Title Discovery**: Reads `~/.codex/session_index.jsonl` so `codex_list_threads` shows human-readable conversation names (`threadName`) alongside workspace paths and UUIDs.
- **Idempotent In-Flight Guard**: Tracks pending `request_id` per thread to prevent accidental duplicate sends.
- **Zero External Dependencies**: Pure Node.js ESM (`Node.js >= 20`).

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
3. To sync updates on another computer later, simply run `git pull` inside `%USERPROFILE%\.gemini\config\plugins\codex-bridge`—bindings are stored outside the checkout.

## Environment Variables & Remote SSH Mode (Optional)

**Recommended: use `manage.cmd` menu "7" to add another PC** (script: [remote.ps1](remote.ps1)). Prerequisites: codex-bridge is installed on the other PC and this PC can log in over ssh without a password (e.g. via Tailscale). Given `user@ip` and a name (e.g. `serena`), it tests ssh, checks the remote version (warns if older), generates the Antigravity plugin `plugins\codex-bridge-<name>` so local Antigravity can use the remote Codex, and optionally adds `[mcp_servers.agy_bridge_<name>]` to the local Codex `config.toml` (backed up first) so local Codex can message the remote Antigravity inbox. "Remove" deletes both. Remote plugin paths containing spaces are not supported yet. Manual configuration follows.

- `CODEX_BRIDGE_STATE_DIR` overrides the binding directory. The default is `%USERPROFILE%\.gemini\codex-bridge\threads.json`. If missing, the first read copies bindings from the current plugin folder or the default plugin installation, in that order. The original remains intact. Run `npm run doctor` to verify migration before uninstalling and back up `dingtalk/.env` separately.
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

## Bidirectional mode

1. **Enable the Antigravity Sidecar once.** With the plugin installed at `~/.gemini/config/plugins/codex-bridge`, merge this entry into `~/.gemini/config/config.json`. Keep all existing settings and other sidecars. Requires Antigravity App on Windows and Node.js on PATH.

   ```json
   { "sidecars": { "codex-bridge/bridge": { "enabled": true } } }
   ```

   - Check connectivity with `npm run doctor`. Set the entry to `false` before uninstalling or to disable it. MCP registration alone leaves the Sidecar disabled.
   - Discovery runs every 10 seconds. Codex and authorized DingTalk users can send messages as you to existing conversations visible to the app. Limit access to trusted users. Prefer `sessionId` and require it for ambiguous labels or paths.
   - Requests run sequentially per conversation for up to one hour. Results remain locally for about seven days. The Sidecar uses local `agentapi` and watches new `transcript.jsonl` records. After an interruption, check the conversation or use `agy_wait` before resending. Use the same `AGY_BRIDGE_DIR` for the Sidecar, MCP and gateway.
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
   - Run all tests with `npm test`.

## Optional DingTalk Stream gateway

1. Create an internal enterprise app, enable the robot, select Stream mode, publish it and configure access. Add the robot to each target group.
2. Grant **企业内机器人发送消息权限** for [direct messages](https://dingtalk.apifox.cn/api-140273128), [group messages](https://dingtalk.apifox.cn/api-140274320) and [incoming file downloads](https://dingtalk.apifox.cn/api-140599627). Verify [media upload](https://s.apifox.cn/apidoc/docs-site/467052/api-9093351) access in the app console. Internal apps normally have it by default.
3. Run `.\setup.ps1 -SetupDingTalk`, fill in `DINGTALK_CLIENT_ID` and `DINGTALK_CLIENT_SECRET` in `dingtalk/.env`, then start `dingtalk\start.cmd`. Send a message, copy the logged `senderStaffId` into `ALLOWED_SENDER_STAFF_IDS` (comma-separated) and restart. Access is denied by default. With an empty list, `ALLOW_ALL_SENDERS=true` lets anyone who can reach the robot direct local agents.
4. Use `/list` and `/use 1` to choose a session, or send `/codex <prompt>`, `/agy <prompt>` or `/help`. Incoming images are downloaded and passed to the agent as local paths.

### Reply attachments

Reference files on the gateway computer explicitly in the agent reply. Both direct and group chats support attachments. Everyone in the group can see files sent there.

```text
![Preview](<D:\Reports\weekly chart.png>)
[[file:D:\Reports\weekly.pdf]]
```

Bare paths do not trigger uploads. Each reply can send up to five files of up to 20 MB each. Images can be png, jpg, jpeg, gif, webp or bmp. Other files can be pdf, txt, md, log, csv, json, zip, docx, xlsx or pptx. DingTalk may impose lower limits. The text reply lists failed attachments. Explicit references trigger automatic uploads, so restrict access to trusted users and keep private files out of replies.

Writing a new image removes regular files last modified over seven days ago from the same upload directory. Keep permanent files elsewhere.

## Upgrading from 1.5.0 or earlier

Old versions have no `manage.cmd` or `setup.ps1`, so clean up manually. Fully quit Antigravity and Codex and close the DingTalk gateway window first.

| Path | Contents | Action |
| :--- | :--- | :--- |
| `%USERPROFILE%\.gemini\config\plugins\codex-bridge` | Old plugin, including `threads.json` bindings and DingTalk `dingtalk\.env` / `.state.json` / `node_modules` | **Delete**. To keep bindings, first copy its `threads.json` to `%USERPROFILE%\.gemini\codex-bridge\`; back up `dingtalk\.env` if needed |
| `%USERPROFILE%\.gemini\config\plugins\codex-bridge-<name>` | Hand-made remote SSH plugins (e.g. `codex-bridge-serena`) | **Delete**, then re-add via menu "7" |
| `%USERPROFILE%\.gemini\agy-bridge` | Inbox state (session registry, queues) | Disable the Sidecar and drain pending requests before cleanup |
| `[mcp_servers.agy_bridge]` and hand-written `agy_bridge_remote` sections in `%USERPROFILE%\.codex\config.toml` | Codex registrations | Keep when reinstalling to the same path; otherwise remove them (back up first) |
| `%USERPROFILE%\.codex\bin\codex.exe` | Codex copy for SSH | Keep; refresh with `setup.ps1 -CopyCodexExe` when `doctor` reports it stale |

`%USERPROFILE%\.gemini\codex-bridge` (the new binding directory) is not legacy; keep it.

One-shot cleanup (keeps Codex registrations and the `codex.exe` copy):

```powershell
$p = "$env:USERPROFILE\.gemini\config\plugins"
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'codex-bridge' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Get-ChildItem $p -Directory -Filter 'codex-bridge*' | Remove-Item -Recurse -Force
Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\agy-bridge" -ErrorAction SilentlyContinue
```

Then install via [Quick start](#quick-start).

## Uninstall and reinstall

Easiest: run `manage.cmd` in the plugin directory, choose "6" (it can also delete the plugin directory), then reinstall via [Quick start](#quick-start). Manual steps follow.

1. Commit and push any source changes you want to keep to your own remote. Back up `dingtalk/.env` outside the checkout. Never commit secrets. Run `npm run doctor` to verify binding migration. The gateway keeps `.env`, `.state.json` and `uploads/` in `dingtalk/`. Back up routes and images separately if needed.
2. Disable the Sidecar, then run `.\setup.ps1 -Uninstall` from the plugin root. It backs up `config.toml` before removing `[mcp_servers.agy_bridge]` and stops waiters and the gateway launched with absolute script paths in this checkout. The checkout and `~/.codex/bin/codex.exe` remain.
3. To erase shared data, use `.\setup.ps1 -Uninstall -PurgeState` in step 2. It lists and deletes the inbox directory (default `%USERPROFILE%\.gemini\agy-bridge`), the shared binding directory and `~/.codex/bridge-uploads`. Environment overrides apply. This affects every installation sharing these directories. Any remaining legacy `threads.json` may be imported again.
4. Close Antigravity and Codex, leave the checkout and delete the old plugin folder. Repeat the `git clone` step in [Quick start](#quick-start), enter the new checkout and run `.\setup.ps1 -RegisterAgyBridge`. Add `-SetupDingTalk` if needed and restore your backed-up `.env`. Finish with `npm run doctor`.

If the registered command is missing or points elsewhere, verify the intended installation. Use `.\setup.ps1 -RegisterAgyBridge -Force` to back up the config and replace only `command`. Check any SSH arguments first because existing arguments are preserved.
