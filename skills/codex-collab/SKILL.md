---
name: codex-collab
description: >-
  Collaborate with live OpenAI Codex Desktop sessions per workspace via the
  codex_bridge MCP server (codex_ask, codex_wait, codex_list_threads,
  codex_bind_thread). Use whenever the user asks to talk to Codex, delegate
  analysis/review/tasks to Codex, bind a project's Codex thread, or wait for
  an in-flight Codex reply.
---

# Global Codex Desktop Collaboration (`codex-bridge`)

Use the `codex_bridge` MCP tools to communicate directly with the user's open
Codex Desktop session for each workspace—without shell escaping issues, without
acquiring the session's writer lock, and **without blocking the user's chat**
while Codex is thinking.

## Rules

1. **Never run `codex exec resume`** on a thread that is open in Codex Desktop
   (it causes `thread-store conflict: already has an active writer`). Always
   use `codex_ask` to send messages.
2. **Pass the workspace path (`cwd`)**:
   - Call `codex_ask({ cwd: "<workspace-root>", message: "..." })` (or pass an
     explicit `threadId`). By default `codex_ask` waits only **3 seconds** so
     fast replies return immediately while longer tasks do not block the chat.
   - If the workspace is not yet bound in `threads.json`, call
     `codex_list_threads({ cwd: "<workspace-root>" })` to inspect recent Codex
     Desktop sessions (including `threadName`), bind via `codex_bind_thread`,
     and then call `codex_ask`.
3. **Non-blocking background wait (chat while waiting!)**:
   - If `codex_ask` returns `status: "completed"`, deliver the `reply` right away.
   - If `codex_ask` returns `status: "queued"`, `"timeout"`, or `"in_flight"`:
     - **NEVER call `codex_ask` again with the same prompt**.
     - Immediately run the returned `wait_command` using `run_command` with
       **`WaitMsBeforeAsync: 500`** and **`NotificationTimeoutSeconds: 600`**.
     - Once backgrounded, tell the user the task is running in Codex Desktop and
       they can continue chatting normally; when the background watcher finishes,
       Antigravity will automatically wake you up with Codex's JSON reply.
     - *(If the background watcher itself times out after 600s, run the exact
       same `wait_command` again with the same `request_id`—never resend.)*
     - *(Only use `codex_wait` directly when you want an instant status check
       with `timeoutSeconds: 0` or when terminal execution is unavailable.)*
4. **Keep Codex Desktop open**: The target thread must remain open in the
   Codex Desktop app so queued messages are processed.
5. **Unattended remote hosts**: When delegating to a remote unattended Codex
   host, instruct it to prefer CLI/scripts, avoid Computer Use unless
   necessary, and report any approval/decision requests in its text reply
   instead of opening interactive popups.
