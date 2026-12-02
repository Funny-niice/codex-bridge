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
Codex Desktop session for each workspace—without shell escaping issues and
without acquiring the session's writer lock.

## Rules

1. **Never run `codex exec resume`** on a thread that is open in Codex Desktop
   (it causes `thread-store conflict: already has an active writer`). Always
   use `codex_ask` / `codex_wait`.
2. **Pass the workspace path (`cwd`)**:
   - Call `codex_ask({ cwd: "<workspace-root>", message: "..." })` (or pass an
     explicit `threadId`).
   - If the workspace is not yet bound in `threads.json`, call
     `codex_list_threads({ cwd: "<workspace-root>" })` to inspect recent Codex
     Desktop sessions for that project. If there is a clear match (or once the
     user picks one), call `codex_bind_thread({ cwd, threadId, label })` and
     then call `codex_ask`.
3. **Timeout handling (strictly idempotent)**:
   - If `codex_ask` returns `status: "timeout"` or `status: "in_flight"`,
     **NEVER call `codex_ask` again with the same prompt**.
   - Instead, call `codex_wait({ cwd, requestId })` (or `{ threadId, requestId }`)
     to keep waiting for the exact same turn until `status: "completed"`.
4. **Keep Codex Desktop open**: The target thread must remain open in the
   Codex Desktop app so queued messages are processed.
